import crypto, { BinaryToTextEncoding } from 'crypto';
import axios from 'axios';
import moment, {Moment} from 'moment';
import sharp from 'sharp';

import {appStatus} from './app-status';
import {db} from './database';
import {IEntry, IStringObj, IReleaseData} from './shared-interfaces';
import {getLatestVersion, setLatestVersion, getLastModified, setLastModified} from './misc-db-service';

const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMnumCharsOPQRSTUVWXYZ0123456789';

export const flipObject = (obj: IStringObj): IStringObj => {
  const ret: IStringObj = {};

  Object.keys(obj).forEach(key => {
    ret[obj[key]] = key;
  });

  return ret;
};

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export const generateRandom = (numChars = 8, namespace?: string): string => {
  let nameSpaceFull = '';

  const randomId = Array(numChars)
    .join()
    .split(',')
    .map(() => chars.charAt(Math.floor(Math.random() * chars.length)))
    .join('');

  if (namespace && namespace.length) {
    nameSpaceFull = `${namespace}-`;
  }

  return `${nameSpaceFull}${randomId}`;
};

export const getRandomHex = (): string => crypto.randomUUID().replace(/-/g, '');
export const getRandomUUID = (): string => crypto.randomUUID();
export const getRandomCodeVerifier = (): string => {
  return crypto.randomBytes(32).toString('base64url');
};
export const getCodeChallenge = (codeVerifier: string): string => {
  return crypto
    .createHash('sha256')
    .update(codeVerifier.trim(), 'ascii')
    .digest('base64url' as BinaryToTextEncoding);
};

export const getRandomVisitorMid = (): string => {
  const part1 = BigInt('0x' + crypto.randomBytes(8).toString('hex'))
    .toString()
    .slice(0, 19)
    .padStart(19, '1');

  const part2 = BigInt('0x' + crypto.randomBytes(8).toString('hex'))
    .toString()
    .slice(0, 19)
    .padStart(19, '1');

  return `${part1}${part2}`;
};

export const resetSchedule = async (): Promise<void> => {
  await db.schedule.removeAsync({}, {multi: true});
  await db.entries.updateAsync<IEntry, any>({linear: {$exists: false}}, {$unset: {channel: true}}, {multi: true});
};

export const cleanEntries = async (): Promise<void> => {
  const now = new Date().valueOf();
  await db.entries.removeAsync({end: {$lt: now}}, {multi: true});
};

interface IFetchedEntry {
  id: string;
  start: number;
}

// Removes cached entries that a complete, successful fetch no longer returns, e.g. because the provider
// withdrew an asset and published a replacement. Call it only after the whole fetch succeeded: an entry
// missing from a partial response is not a withdrawn one.
//
// An entry is only removed if it starts inside the span the response covers (at or after its earliest
// start), so a long event that began before that span is kept even though the response omits it.
export const removeWithdrawnEntries = async (
  match: {from: string; channel?: string | number; linear?: boolean},
  fetched: IFetchedEntry[],
): Promise<number> => {
  const starts = fetched.map(f => f.start).filter(start => Number.isFinite(start));

  if (starts.length === 0) {
    return 0;
  }

  const fetchedIds = new Set(fetched.map(f => f.id));

  const cached = await db.entries.findAsync<IEntry>({
    from: match.from,
    ...(match.channel !== undefined && {channel: match.channel}),
    ...(match.linear !== undefined && {linear: match.linear}),
    end: {$gt: Date.now()},
    start: {$gte: Math.min(...starts)},
  });

  let removed = 0;

  for (const entry of cached) {
    if (!fetchedIds.has(entry.id)) {
      console.log('Removing withdrawn entry: ', entry.name);
      await db.entries.removeAsync({id: entry.id}, {});
      removed++;
    }
  }

  return removed;
};

export const removeAllEntries = async (): Promise<void> => {
  await db.schedule.removeAsync({}, {multi: true});
  await db.entries.removeAsync({}, {multi: true});
};

export const removeChannelStatus = (channelId: string | number): void => {
  try {
    if (appStatus.channels?.[channelId]?.heartbeatTimer) {
      clearTimeout(appStatus.channels[channelId].heartbeatTimer);
    }

    delete appStatus.channels[channelId];
  } catch (e) {
    console.error(e);
    console.log(`Failed to delete info for channel #${channelId}`);
  }
};

export const clearChannels = (): void => {
  Object.keys(appStatus.channels).forEach(key => {
    removeChannelStatus(key);
  });

  appStatus.channels = {};
};

export const normalTimeRange = (): [Moment, Moment] => [
  moment().subtract(2, 'hours'),
  moment().add(2, 'days').endOf('day'),
];

export const downloadImage = async (url: string): Promise<Buffer> => {
  const response = await axios({
    responseType: 'arraybuffer',
    url,
  });

  return Buffer.from(response.data, 'binary');
};

// "height" scales both images to that height first (needed for large sources such as SVG logos)
export const combineImages = async (url1: string, url2: string, height?: number): Promise<string> => {
  const [source1, source2] = await Promise.all([downloadImage(url1), downloadImage(url2)]);

  const resize = (input: Buffer): Promise<Buffer> => (height ? sharp(input).resize({height}).png().toBuffer() : Promise.resolve(input));
  const [image1, image2] = await Promise.all([resize(source1), resize(source2)]);

  const img1 = sharp(image1);
  const img2 = sharp(image2);

  const [metadata1, metadata2] = await Promise.all([img1.metadata(), img2.metadata()]);
  const [buffer1, buffer2] = await Promise.all([img1.toBuffer(), img2.toBuffer()]);

  const combinedWidth = metadata1.width + metadata2.width + 48;
  const maxHeight = Math.max(metadata1.height, metadata2.height) + 24;

  const combinedImage = sharp({
    create: {
      background: {
        alpha: 0,
        b: 0,
        g: 0,
        r: 0,
      },
      channels: 4,
      height: maxHeight,
      width: combinedWidth,
    },
  })
    .composite([
      {
        input: buffer1,
        left: 12,
        top: 12,
      },
      {
        input: buffer2,
        left: 36 + metadata1.width,
        top: 12,
      },
    ])
    .png();

  const combinedBuffer = await combinedImage.toBuffer();

  return `data:image/png;base64,${combinedBuffer.toString('base64')}`;
};

export const isBase64 = (str?: string): boolean => {
  if (!str || str.length === 0) {
    return false;
  }

  try {
    return Buffer.from(str, 'base64').toString('base64') === str;
  } catch (e) {
    return false;
  }
};

export const latestRelease = async (): Promise<string> => {
  let latest_version = await getLatestVersion();
  try {
    const url = [
      'https://',
      'api.',
      'github.',
      'com',
      '/repos',
      '/tonywagner',
      '/EPlusTV',
      '/releases',
      '/latest',
    ].join('');

    let headers = {}
    const last_modified = await getLastModified();
    if ( last_modified != '' ) {
      headers['If-Modified-Since'] = last_modified;
    }

    const response = await axios.get(url, {headers});

    if ( response ) {
      if ( response.data && response.data.tag_name ) {
        latest_version = response.data.tag_name;
        await setLatestVersion(latest_version);
      }
      if ( response.headers && response.headers['last-modified'] ) {
        await setLastModified(response.headers['last-modified']);
      }
    }
  } catch (e) {
    //console.error(e);
    //console.log('Failed to retrieve latest version number');
  }
  return latest_version;
};
