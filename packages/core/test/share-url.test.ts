import { describe, expect, it } from 'vitest';
import { findShareUrl } from '../src/share-url.js';

describe('findShareUrl', () => {
  it.each([
    [
      'Douyin share text',
      '8.02 05/14 kQx:/ a@b.cd :1pm 周末去海边拍了一段延时 夕阳太好看了 # 旅行 # 延时摄影 # vlog  https://v.douyin.com/Ab3dEfGh12k/ 复制此链接，打开Dou音搜索，直接观看视频！',
      'https://v.douyin.com/Ab3dEfGh12k/',
    ],
    ['Bilibili', '【一个视频标题-哔哩哔哩】 https://b23.tv/AbCdEfG', 'https://b23.tv/AbCdEfG'],
    ['Xiaohongshu, full-width comma right after', '小明发布了一篇小红书笔记，快来看吧！ 😆 Ab12Cd 😆 http://xhslink.com/a/AbCdEf，复制本条信息，打开【小红书】App查看精彩内容！', 'http://xhslink.com/a/AbCdEf'],
    ['Kuaishou', 'https://v.kuaishou.com/AbCd12 某某的作品 复制此消息，打开【快手】直接观看！', 'https://v.kuaishou.com/AbCd12'],
    ['Chinese text right after the link', '看这个https://v.douyin.com/AbC/复制此链接', 'https://v.douyin.com/AbC/'],
    ['YouTube with query', 'https://youtu.be/dQw4w9WgXcQ?si=Xy-12_ab', 'https://youtu.be/dQw4w9WgXcQ?si=Xy-12_ab'],
    ['TikTok with @ in the path', 'Check this out! https://www.tiktok.com/@some.user/video/7301234567890123456?is_from_webapp=1&sender_device=pc.', 'https://www.tiktok.com/@some.user/video/7301234567890123456?is_from_webapp=1&sender_device=pc'],
    ['sentence punctuation after the link', 'Watch (https://example.com/v/1), then reply.', 'https://example.com/v/1'],
    ['balanced parentheses kept', 'https://en.wikipedia.org/wiki/Film_(disambiguation)', 'https://en.wikipedia.org/wiki/Film_(disambiguation)'],
    ['quoted link', '“https://example.com/watch?v=1”', 'https://example.com/watch?v=1'],
    ['plain link with spaces around', '  https://www.youtube.com/watch?v=abc  ', 'https://www.youtube.com/watch?v=abc'],
    ['upper-case scheme', 'HTTPS://EXAMPLE.COM/A', 'HTTPS://EXAMPLE.COM/A'],
    ['local address', 'http://127.0.0.1:5173/ntsc.webm', 'http://127.0.0.1:5173/ntsc.webm'],
    ['without a scheme', '复制打开抖音 v.douyin.com/Ab3dEfGh12k/ 看看', 'https://v.douyin.com/Ab3dEfGh12k/'],
    ['first of several links', 'a https://b23.tv/One and https://b23.tv/Two', 'https://b23.tv/One'],
  ])('%s', (_name, text, expected) => {
    expect(findShareUrl(text)).toBe(expected);
  });

  it.each([
    ['empty', ''],
    ['no link', '复制此链接，打开Dou音搜索，直接观看视频！'],
    ['e-mail like text is not a link', 'p@d.nq :4pm'],
    ['host without a path', 'see example.com for more'],
    ['numbers that look like a host', '1.74 11/27'],
    ['scheme only', 'https:// 复制'],
    ['other schemes', 'file:///C:/video.mp4 ftp://example.com/a'],
  ])('none in %s', (_name, text) => {
    expect(findShareUrl(text)).toBeNull();
  });
});
