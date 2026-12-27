import HLS from 'hls-parser';
import axios from 'axios';
import _ from 'lodash';

import {userAgent} from './user-agent';
import {IHeaders, THeaderInfo} from './shared-interfaces';
import {cacheLayer, promiseCache} from './caching';
import {proxySegments} from './misc-db-service';

const isRelativeUrl = (url?: string): boolean => (url?.startsWith('http') ? false : true);
const cleanUrl = (url: string): string => url.replace(/(\[.*\])/gm, '').replace(/(?<!:)\/\//gm, '/');
const createBaseUrl = (url: string): string => {
  const cleaned = url.replace(/\.m3u8.*$/, '');
  return cleaned.substring(0, cleaned.lastIndexOf('/') + 1);
};
const createBaseUrlChunklist = (url: string, network: string): string => {
  const cleaned = url.replace(/\.m3u8.*$/, '');
  let filteredUrl: string[] | string = cleaned.split('/');

  if (network === 'foxsports' && !url.includes('akamai')) {
    filteredUrl = filteredUrl.filter(seg => !seg.match(/=/));
  }

  filteredUrl = filteredUrl.join('/');
  return filteredUrl.substring(0, filteredUrl.lastIndexOf('/') + 1);
};
const usesHostRoot = (url: string): boolean => url.startsWith('/');
const convertHostUrl = (url: string, fullUrl: string): string => {
  const uri = new URL(fullUrl);

  return `${uri.origin}${url}`;
};
const isBase64Uri = (url: string) => url.indexOf('base64') > -1 || url.startsWith('data');

const reTarget = /#EXT-X-TARGETDURATION:([0-9]+)/;
const reAudioTrack = /#EXT-X-MEDIA:TYPE=AUDIO.*?,URI="([^"]+?)"/gm;
const reMap = /#EXT-X-MAP:URI="([^"]+)"/gm;
const reSubMap = /#EXT-X-MEDIA:TYPE=SUBTITLES.*?,URI="([^"]+?)"/gm;
const reSubMapVictory = /#EXT-X-MEDIA:.*TYPE=SUBTITLES.*URI="([^"]+)"/gm;
const reSubMapYT = /#EXT-X-MEDIA:URI="([^"]+)",TYPE=SUBTITLES.*/gm;
const reVersion = /#EXT-X-VERSION:(\d+)/;

const updateVersion = (playlist: string): string =>
  playlist.replace(reVersion, (match, currentVersion) => {
    const numericValue = +currentVersion;
    const newVersion = numericValue < 5 ? 5 : numericValue;
    return `#EXT-X-VERSION:${newVersion}`;
  });

const getTargetDuration = (chunklist: string, divide = true): number => {
  let targetDuration = 2;

  const tester = reTarget.exec(chunklist);

  if (tester && tester[1]) {
    targetDuration = divide ? Math.floor(parseInt(tester[1], 10) / 2) : parseInt(tester[1], 10);

    if (!_.isNumber(targetDuration) || _.isNaN(targetDuration)) {
      targetDuration = 2;
    }
  }

  return targetDuration;
};

const handleDateranges = (manifest: string, network: string): string => {
  if (!['foxone', 'pwhl'].includes(network)) {
    return manifest;
  }
  return manifest.replace(/#EXT-X-DATERANGE.*\n/gm, '');
};

const parseReplacementUrl = (uri: string, manifestUrl: string): string => {
  if (isRelativeUrl(uri)) {
    if (usesHostRoot(uri)) {
      return convertHostUrl(uri, manifestUrl);
    }
    const base = createBaseUrl(manifestUrl);
    const cleanedUri = cleanUrl(`${base}${uri.split('?')[0]}`);
    const query = uri.includes('?') ? `?${uri.split('?')[1]}` : '';
    return `${cleanedUri}${query}`;
  }
  return uri.replace(/\/(\d+_\w+\/\*\~\/)/, '/');
};

export class PlaylistHandler {
  public playlist: string;
  private chunklistUrlMap: Map<string, string> = new Map();
  private subtitleChunklists: Set<string> = new Set();

  private baseUrl: string;
  private baseProxyUrl: string;
  private headers: THeaderInfo;
  private overlayCookies?: string[];
  private currentHeaders?: IHeaders;
  private channel: string;
  private segmentDuration: number;
  private network: string;
  private eventId: string | number;

  constructor(headers: THeaderInfo, appUrl: string, channel: string, network: string, eventId: string | number) {
    this.headers = headers;
    this.channel = channel;
    this.baseUrl = `${appUrl}/channels/${channel}/`;
    this.baseProxyUrl = `${appUrl}/chunklist/${channel}/`;
    this.network = network;
    this.eventId = eventId;
  }

  public async initialize(manifestUrl: string): Promise<void> {
    const headers = await this.getHeaders();
    await this.parseManifest(manifestUrl, headers);
  }

  public async getSegmentOrKey(segmentId: string): Promise<ArrayBuffer> {
    try {
      const headers = await this.getHeaders();
      return cacheLayer.getDataFromSegment(segmentId, headers, this.network);
    } catch (e) {
      console.log('Could not get segment or key properly!');
      console.error(e);
      //throw e;
    }
  }

  public async parseManifest(manifestUrl: string, headers: IHeaders): Promise<void> {
    try {
      if (!('Accept-Encoding' in headers)) {
        headers['Accept-Encoding'] = 'identity';
      }
      if (!('User-Agent' in headers)) {
        headers['User-Agent'] = userAgent;
      }

      const {
        data: manifest,
        request,
        headers: resHeaders,
      } = await axios.get<string>(manifestUrl, {
        headers: headers,
      });

      const processedManifest = ['foxone', 'pwhl'].includes(this.network) ? handleDateranges(manifest, this.network) : manifest;

      if (resHeaders['set-cookie']) {
        this.overlayCookies = resHeaders['set-cookie'];
      }

      const realManifestUrl = request.res.responseUrl;

      let urlParams = '';
      if (this.network === 'foxsports' || ['foxone', 'pwhl'].includes(this.network)) {
        try {
          const parsedUrl = new URL(realManifestUrl);
          urlParams = parsedUrl.search;
        } catch (error) {
          console.error('Invalid URL provided:', error);
          urlParams = '';
        }
      }

      const playlist = HLS.parse(processedManifest);

      /** Sort playlist so highest resolution is first in list (Emby workaround) */
      playlist.variants?.sort((v1, v2) => {
        if (v1.bandwidth > v2.bandwidth) {
          return -1;
        }

        if (v1.bandwidth < v2.bandwidth) {
          return 1;
        }

        return 0;
      });

      const isUHDStream = playlist.variants?.some(variant => variant.resolution?.width >= 3840);

      const clonedManifest = updateVersion(HLS.stringify(playlist));
      let updatedManifest = clonedManifest;

      const cleanForChunklist = (url: string): string => {
        try {
          const parsedUrl = new URL(url);
          return parsedUrl.pathname.split('/').pop()?.replace(/\.m3u8$/, '') || 'chunklist';
        } catch {
          return url.split('/').pop()?.replace(/\.m3u8$/, '') || 'chunklist';
        }
      };

      const mergeQueryParams = (baseUrl: string, params: string): string => {
        try {
          const base = new URL(baseUrl);
          const existingParams = new URLSearchParams(base.search);
          const newParams = new URLSearchParams(params);
          newParams.forEach((value, key) => {
            existingParams.set(key, value);
          });
          base.search = existingParams.toString();
          return base.toString();
        } catch {
          return `${baseUrl}${params}`;
        }
      };

      if (this.network === 'victory' || this.network === 'bally') {
        const subTracks = [...manifest.matchAll(reSubMapVictory)];
        subTracks.forEach(track => {
          if (track && track[1]) {
            const fullChunklistUrl = parseReplacementUrl(track[1], realManifestUrl);
            const chunklistName = cacheLayer.getChunklistFromUrl(fullChunklistUrl);
            updatedManifest = updatedManifest.replace(track[1], `${this.baseProxyUrl}${chunklistName}.m3u8`);
          }
        });
      }

      if (this.network === 'pwhl') {
        const subTracks = [...manifest.matchAll(reSubMapYT)];
        subTracks.forEach(track => {
          if (track && track[1]) {
            const fullChunklistUrl = parseReplacementUrl(track[1], realManifestUrl);
            const chunklistName = cacheLayer.getChunklistFromUrl(fullChunklistUrl);
            updatedManifest = updatedManifest.replace(track[1], `${this.baseProxyUrl}${chunklistName}.m3u8`);
          }
        });
      }

      if (this.network !== 'foxsports' && this.network != 'pwhl') {
        const audioTracks = [...processedManifest.matchAll(reAudioTrack)];
        audioTracks.forEach(track => {
          if (track && track[1]) {
            const fullChunklistUrl = parseReplacementUrl(track[1], realManifestUrl);
            const chunklistUrlForName = ['foxone', 'pwhl'].includes(this.network) && isUHDStream ? cleanForChunklist(fullChunklistUrl) : fullChunklistUrl;
            const chunklistName = cacheLayer.getChunklistFromUrl(chunklistUrlForName);
            if (['foxone', 'pwhl'].includes(this.network) && isUHDStream) {
              const fullUrl = urlParams ? mergeQueryParams(fullChunklistUrl, urlParams) : fullChunklistUrl;
              this.chunklistUrlMap.set(chunklistName, fullUrl);
            }
            updatedManifest = updatedManifest.replace(track[1], `${this.baseProxyUrl}${chunklistName}.m3u8`);
          }
        });

        const subTracks = [...processedManifest.matchAll(reSubMap)];
        subTracks.forEach(track => {
          if (track && track[1]) {
            const fullChunklistUrl = parseReplacementUrl(track[1], realManifestUrl);
            const chunklistUrlForName = ['foxone', 'pwhl'].includes(this.network) && isUHDStream ? cleanForChunklist(fullChunklistUrl) : fullChunklistUrl;
            const chunklistName = cacheLayer.getChunklistFromUrl(chunklistUrlForName);
            this.subtitleChunklists.add(chunklistName);
            if (['foxone', 'pwhl'].includes(this.network) && isUHDStream) {
              const fullUrl = urlParams ? mergeQueryParams(fullChunklistUrl, urlParams) : fullChunklistUrl;
              this.chunklistUrlMap.set(chunklistName, fullUrl);
            }
            updatedManifest = updatedManifest.replace(track[1], `${this.baseProxyUrl}${chunklistName}.m3u8`);
          }
        });

        if (['foxone', 'pwhl'].includes(this.network) && isUHDStream && audioTracks.length === 0 && subTracks.length === 0) {
          if (playlist.media && playlist.media.length > 0) {
            playlist.media.forEach(media => {
              if (media.type === 'AUDIO' || media.type === 'SUBTITLES') {
                const fullChunklistUrl = parseReplacementUrl(media.uri, realManifestUrl);
                const chunklistUrlForName = cleanForChunklist(fullChunklistUrl);
                const chunklistName = cacheLayer.getChunklistFromUrl(chunklistUrlForName);
                const fullUrl = urlParams ? mergeQueryParams(fullChunklistUrl, urlParams) : fullChunklistUrl;
                this.chunklistUrlMap.set(chunklistName, fullUrl);
                updatedManifest = updatedManifest.replace(media.uri, `${this.baseProxyUrl}${chunklistName}.m3u8`);
              }
            });
          } else {
            const lines = processedManifest.split('\n');
            lines.forEach(line => {
              if (line.includes('TYPE=AUDIO') || line.includes('TYPE=SUBTITLES')) {
                const uriMatch = line.match(/URI="([^"]+?)"/);
                if (uriMatch && uriMatch[1]) {
                  const fullChunklistUrl = parseReplacementUrl(uriMatch[1], realManifestUrl);
                  const chunklistUrlForName = cleanForChunklist(fullChunklistUrl);
                  const chunklistName = cacheLayer.getChunklistFromUrl(chunklistUrlForName);
                  const fullUrl = urlParams ? mergeQueryParams(fullChunklistUrl, urlParams) : fullChunklistUrl;
                  this.chunklistUrlMap.set(chunklistName, fullUrl);
                  updatedManifest = updatedManifest.replace(uriMatch[1], `${this.baseProxyUrl}${chunklistName}.m3u8`);
                }
              }
            });
          }
        }
      }

      playlist.variants?.forEach(variant => {
        const fullChunklistUrl = parseReplacementUrl(variant.uri, realManifestUrl);
        const chunklistUrlForName = ['foxone', 'pwhl'].includes(this.network) && isUHDStream ? cleanForChunklist(fullChunklistUrl) : fullChunklistUrl;
        const chunklistName = cacheLayer.getChunklistFromUrl(chunklistUrlForName);
        if (['foxone', 'pwhl'].includes(this.network) && isUHDStream) {
          const fullUrl = urlParams ? mergeQueryParams(fullChunklistUrl, urlParams) : fullChunklistUrl;
          this.chunklistUrlMap.set(chunklistName, fullUrl);
        }
        updatedManifest = updatedManifest.replace(variant.uri, `${this.baseProxyUrl}${chunklistName}.m3u8`);
      });

      for (const key of playlist.sessionKeyList) {
        const fullKeyUrl = isRelativeUrl(key.uri)
          ? usesHostRoot(key.uri)
            ? convertHostUrl(key.uri, realManifestUrl)
            : ['foxone', 'pwhl'].includes(this.network)
              ? cleanUrl(`${createBaseUrl(realManifestUrl)}${key.uri}`)
              : cleanUrl(`${realManifestUrl}${key.uri}`)
          : key.uri;

        const response = await axios.get<string>(fullKeyUrl, {
          headers: headers,
          responseType: 'arraybuffer',
        });

        const buffer = Buffer.from(response.data);
        const base64String = buffer.toString('base64');

        updatedManifest = updatedManifest.replace(key.uri, 'data:text/plain;base64,' + base64String);
      }

      this.playlist = updatedManifest;
    } catch (e) {
      console.log('Could not parse M3U8 properly!');
      console.error(e);
      //throw e;
    }
  }

  public cacheChunklist(chunklistId: string): Promise<string> {
    if (this.segmentDuration) {
      return promiseCache.getPromise(chunklistId, () => this.proxyChunklist(chunklistId), this.segmentDuration * 1000);
    }

    return this.proxyChunklist(chunklistId);
  }

  private async proxyChunklist(chunkListId: string): Promise<string> {
    const proxyAllSegments = await proxySegments();

    try {
      let url = this.chunklistUrlMap.get(chunkListId);
      if (!url) {
        url = cacheLayer.getChunklistFromId(chunkListId);
      }

      const headers = await this.getHeaders();

      if (!('Accept-Encoding' in headers)) {
        headers['Accept-Encoding'] = 'identity';
      }
      if (!('User-Agent' in headers)) {
        headers['User-Agent'] = userAgent;
      }

      const {data: chunkList, request} = await axios.get<string>(url, {
        headers: headers,
      });

      const processedChunklist = ['foxone', 'pwhl'].includes(this.network) ? handleDateranges(chunkList, this.network) : chunkList;

      const realChunklistUrl = request.res.responseUrl;
      const baseManifestUrl = cleanUrl(createBaseUrlChunklist(realChunklistUrl, this.network));
      const keys = new Set<string>();

      const clonedChunklist = updateVersion(processedChunklist);
      let updatedChunkList = clonedChunklist;

      const chunks = HLS.parse(clonedChunklist);

      // Subtitle segments are WebVTT text, so they can't be served as MPEG-TS (ffmpeg fails to open the stream)
      const segmentExt = this.subtitleChunklists.has(chunkListId) ? 'vtt' : 'ts';

      const shouldProxy =
        proxyAllSegments || (!['foxone', 'pwhl'].includes(this.network) && baseManifestUrl.includes('akamai')) || this.network === 'mlbtv' || this.network === 'midco';

      chunks.segments.forEach(segment => {
        const segmentUrl = segment.uri;
        const segmentKey = segment.key?.uri;

        const fullSegmentUrl = isRelativeUrl(segmentUrl)
          ? usesHostRoot(segmentUrl)
            ? convertHostUrl(segmentUrl, baseManifestUrl)
            : cleanUrl(`${baseManifestUrl}${segmentUrl}`)
          : segmentUrl;

        if (
          shouldProxy &&
          // Proxy keyed segments
          (segmentKey ||
            // Proxy non-keyed segments that aren't on ESPN
            (!segmentKey && this.network !== 'espn')) &&
          // Just until I figure out a workaround
          !segmentUrl.endsWith('mp4')
        ) {
          const segmentName = cacheLayer.getSegmentFromUrl(fullSegmentUrl, `${this.channel}-segment`);
          updatedChunkList = updatedChunkList.replace(segmentUrl, `${this.baseUrl}${segmentName}.${segmentExt}`);
        } else {
          updatedChunkList = updatedChunkList.replace(segmentUrl, fullSegmentUrl);
        }

        if (segmentKey && !isBase64Uri(segmentKey)) {
          keys.add(segmentKey);
        }
      });

      if (!this.segmentDuration) {
        this.segmentDuration = getTargetDuration(chunkList);
      }

      keys.forEach(key => {
        const fullKeyUrl = isRelativeUrl(key)
          ? usesHostRoot(key)
            ? convertHostUrl(key, baseManifestUrl)
            : cleanUrl(`${baseManifestUrl}${key}`)
          : key;

        const keyName = cacheLayer.getSegmentFromUrl(fullKeyUrl, `${this.channel}-key`);

        while (updatedChunkList.indexOf(key) > -1) {
          updatedChunkList = updatedChunkList.replace(key, `${this.baseUrl}${keyName}.key`);
        }
      });

      const xMaps = [...updatedChunkList.matchAll(reMap)];

      xMaps.forEach(xmap => {
        if (xmap && xmap[1]) {
          const fullMapUrl = isRelativeUrl(xmap[1])
            ? usesHostRoot(xmap[1])
              ? convertHostUrl(xmap[1], baseManifestUrl)
              : cleanUrl(`${baseManifestUrl}${xmap[1]}`)
            : xmap[1];

          if (shouldProxy) {
            const m4iName = cacheLayer.getSegmentFromUrl(fullMapUrl, `${this.channel}-m4i`);
            updatedChunkList = updatedChunkList.replace(xmap[1], `${this.baseUrl}${m4iName}.m4i`);
          } else {
            updatedChunkList = updatedChunkList.replace(xmap[1], fullMapUrl);
          }
        }
      });

      return updatedChunkList;
    } catch (e) {
      console.log('Could not parse chunklist properly!');
      console.error(e);
      //throw e;
    }
  }

  private async getHeaders(): Promise<IHeaders> {
    let headers: IHeaders = {};

    if (_.isFunction(this.headers)) {
      headers = await this.headers(this.eventId, this.currentHeaders);
    } else {
      headers = _.cloneDeep(this.headers);
    }

    this.currentHeaders = _.cloneDeep(headers);

    if (this.overlayCookies) {
      if (headers.Cookie) {
        headers.Cookie = [
          ...new Set([...(_.isArray(headers.Cookie) ? headers.Cookie : [`${headers.Cookie}`]), ...this.overlayCookies]),
        ];
      } else {
        headers.Cookie = this.overlayCookies;
      }
    }

    return headers;
  }
}
