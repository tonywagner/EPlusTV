import ytdlpWrap from 'yt-dlp-wrap';

const ytdlp = new ytdlpWrap();

interface ILiveStream {
  id: string;
  title: string;
  description: string;
}

export const getLiveEventsFromChannel = async (channelId: string): Promise<ILiveStream[]> => {
  const options = [
    '--flat-playlist',
    '--match-filter',
    'live_status=is_live',
    '--playlist-items',
    '1-10',
    '--dump-json',
  ];

  try {
    const rawStreams = await ytdlp.execPromise([`https://www.youtube.com/channel/${channelId}/streams`, ...options]);

    if (rawStreams && rawStreams.length > 0) {
      return rawStreams
        .split('\n')
        .filter(a => a)
        .map(e => JSON.parse(e) as ILiveStream);
    }

    return [];
  } catch (e) {
    console.error(e);
    console.log('Could not get live streams for channel: ', channelId);
  }
};

export const matchEvent = (streams: ILiveStream[], title: string): ILiveStream | undefined => {
  const [homeTeam, awayTeam] = title.split(' vs ');

  return streams.find(a => a.title.indexOf(homeTeam.split(' ')[0]) > -1 || a.title.indexOf(awayTeam.split(' ')[0]) > -1);
};

export const getEventStream = async (videoId: string): Promise<string | undefined> => {
  const baseOptions = [
    '--js-runtimes',
    'node',
    '--remote-components',
    'ejs:github',
  ];

  try {
    const jsonRaw = await ytdlp.execPromise([`https://www.youtube.com/watch?v=${videoId}`, ...baseOptions, '--dump-single-json']);
    const info = JSON.parse(jsonRaw);
    const masterUrl: string | undefined = info?.formats?.find((f: any) => f.manifest_url && f.manifest_url.startsWith('http'))?.manifest_url;

    if (masterUrl) {
      return masterUrl;
    }

    const streamRaw = await ytdlp.execPromise([`https://www.youtube.com/watch?v=${videoId}`, ...baseOptions, '-f', 'bv*[protocol^=m3u8]/bv*', '-g']);
    const fallbackUrl = streamRaw?.split('\n')[0]?.trim();

    if (fallbackUrl && fallbackUrl !== 'NA' && fallbackUrl.startsWith('http')) {
      return fallbackUrl;
    }

    throw new Error(`Could not get m3u8 for video: ${videoId}`);
  } catch (e) {
    console.error(e);
    console.log('Could not get m3u8 for video: ', videoId);
  }
};
