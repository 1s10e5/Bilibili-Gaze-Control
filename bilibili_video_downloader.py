import urllib.request
import json
import hashlib
import time
import re
import gzip
import os
import subprocess
import sys

class BilibiliVideoDownloader:
    def __init__(self, cookies=None):
        self.cookies = cookies
        self.headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Referer': 'https://www.bilibili.com/',
        }
        if cookies:
            self.headers['Cookie'] = cookies

    def _make_request(self, url, headers_extra=None, raw=False):
        h = self.headers.copy()
        if headers_extra:
            h.update(headers_extra)
        req = urllib.request.Request(url, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = resp.read()
                if raw:
                    return data
                if data[:2] == b'\x1f\x8b':
                    data = gzip.decompress(data)
                return data.decode('utf-8')
        except Exception as e:
            print(f"  请求失败: {e}")
            return None

    def _get_playinfo(self, bvid):
        """从HTML页面提取playinfo"""
        url = f'https://www.bilibili.com/video/{bvid}'
        html = self._make_request(url)
        if not html:
            return None
        m = re.search(r'window\.__playinfo__\s*=\s*(\{.+?\})\s*</script>', html, re.DOTALL)
        if m:
            return json.loads(m.group(1))
        return None

    def parse_url(self, url):
        m = re.search(r'/video/(BV[a-zA-Z0-9]+)', url)
        bvid = m.group(1) if m else None
        page_match = re.search(r'[?&]p=(\d+)', url)
        page = int(page_match.group(1)) if page_match else None
        return bvid, page

    def get_video_info(self, bvid, page=None):
        """获取视频基本信息和cid"""
        url = 'https://api.bilibili.com/x/web-interface/view'
        params = {'bvid': bvid}
        qs = '&'.join(f'{k}={v}' for k, v in params.items())
        full_url = f'{url}?{qs}'
        data_str = self._make_request(full_url)
        if not data_str:
            return None
        try:
            data = json.loads(data_str)
        except:
            return None
        if data['code'] != 0:
            return None
        info = data['data']
        cid = info['cid']
        title = info.get('title', bvid)

        if page and page > 1:
            pages = info.get('pages', [])
            target = next((p for p in pages if p['page'] == page), None)
            if target:
                cid = target['cid']
                title = f"{title}_P{page}_{target.get('part', '')}"
        return {'bvid': bvid, 'cid': cid, 'title': title, 'duration': info.get('duration', 0)}

    def _select_best_streams(self, dash_data):
        """选择最佳视频流(优先H.264)和最佳音频流"""
        videos = sorted(dash_data.get('video', []),
                        key=lambda v: (v.get('id', 0), v.get('bandwidth', 0)),
                        reverse=True)
        audios = sorted(dash_data.get('audio', []),
                        key=lambda a: a.get('bandwidth', 0),
                        reverse=True)

        # 优先选H.264(兼容性好), 其次H.265, 最后AV1
        best_video = None
        for codec_pref in ['avc1', 'hev1', 'av01']:
            for v in videos:
                codecs = v.get('codecs', '').lower()
                if codec_pref in codecs:
                    best_video = v
                    break
            if best_video:
                break
        if not best_video and videos:
            best_video = videos[0]

        best_audio = audios[0] if audios else None
        return best_video, best_audio

    def _download_file(self, url, output_path, desc=""):
        """下载文件并显示进度"""
        h = self.headers.copy()
        h['Referer'] = 'https://www.bilibili.com/'
        req = urllib.request.Request(url, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                total_size = int(resp.headers.get('Content-Length', 0))
                downloaded = 0
                chunk_size = 1024 * 512
                with open(output_path, 'wb') as f:
                    while True:
                        chunk = resp.read(chunk_size)
                        if not chunk:
                            break
                        f.write(chunk)
                        downloaded += len(chunk)
                        if total_size > 0:
                            pct = downloaded * 100 // total_size
                            bar_len = 30
                            filled = int(bar_len * downloaded / total_size)
                            bar = '#' * filled + '-' * (bar_len - filled)
                            sz_mb = downloaded / 1024 / 1024
                            total_mb = total_size / 1024 / 1024
                            print(f"\r  {desc} [{bar}] {pct:3d}% {sz_mb:.1f}/{total_mb:.1f}MB", end='', flush=True)
                print()
            return True
        except Exception as e:
            print(f"\n  下载失败: {e}")
            return False

    def download_video(self, bvid, output_dir='videos', page=None):
        """下载视频和音频流，合并为MP4"""
        info = self.get_video_info(bvid, page)
        if not info:
            print(f"  无法获取视频信息")
            return False

        title = info['title']
        safe_title = re.sub(r'[\\/*?:"<>|]', '_', title)
        print(f"  视频: {safe_title}")

        playinfo = self._get_playinfo(bvid)
        if not playinfo or 'data' not in playinfo:
            print(f"  获取播放信息失败")
            return False

        dash = playinfo['data'].get('dash', {})
        best_video, best_audio = self._select_best_streams(dash)

        if not best_video:
            print(f"  未找到视频流")
            return False

        vid_url = best_video.get('baseUrl') or best_video.get('base_url', '')
        aud_url = best_audio.get('baseUrl') or best_audio.get('base_url', '') if best_audio else ''

        if not os.path.exists(output_dir):
            os.makedirs(output_dir)

        # 下载视频流
        vid_path = os.path.join(output_dir, f'{safe_title}_video.m4s')
        print(f"  下载视频流 (id={best_video.get('id')}, {best_video.get('codecs','')[:50]}...)")
        if not self._download_file(vid_url, vid_path, "视频流"):
            return False

        # 下载音频流
        aud_path = None
        if aud_url and best_audio:
            aud_path = os.path.join(output_dir, f'{safe_title}_audio.m4s')
            print(f"  下载音频流 (id={best_audio.get('id')}, {best_audio.get('codecs','')[:50]}...)")
            if not self._download_file(aud_url, aud_path, "音频流"):
                return False

        # ffmpeg合并为MP4
        mp4_path = os.path.join(output_dir, f'{safe_title}.mp4')
        print(f"  合并为MP4...")
        if aud_path:
            # 有音频: 合并
            result = subprocess.run(
                ['ffmpeg', '-y', '-i', vid_path, '-i', aud_path,
                 '-c', 'copy', '-map', '0:v:0', '-map', '1:a:0',
                 mp4_path],
                capture_output=True, text=True
            )
        else:
            # 无音频: 直接复制视频
            result = subprocess.run(
                ['ffmpeg', '-y', '-i', vid_path, '-c', 'copy', mp4_path],
                capture_output=True, text=True
            )

        if result.returncode != 0:
            print(f"  ffmpeg合并失败: {result.stderr[:200]}")
            return False

        # 清理临时文件
        os.remove(vid_path)
        if aud_path:
            os.remove(aud_path)

        print(f"  完成: {mp4_path}")
        return True

    def download_audio(self, bvid, output_dir='audio', page=None):
        """仅下载音频，转换为MP3"""
        info = self.get_video_info(bvid, page)
        if not info:
            print(f"  无法获取视频信息")
            return False

        title = info['title']
        safe_title = re.sub(r'[\\/*?:"<>|]', '_', title)
        print(f"  视频: {safe_title}")

        playinfo = self._get_playinfo(bvid)
        if not playinfo or 'data' not in playinfo:
            print(f"  获取播放信息失败")
            return False

        dash = playinfo['data'].get('dash', {})
        _, best_audio = self._select_best_streams(dash)

        if not best_audio:
            print(f"  未找到音频流")
            return False

        aud_url = best_audio.get('baseUrl') or best_audio.get('base_url', '')

        if not os.path.exists(output_dir):
            os.makedirs(output_dir)

        # 下载音频流
        aud_path = os.path.join(output_dir, f'{safe_title}_audio.m4s')
        print(f"  下载音频流 (id={best_audio.get('id')}, {best_audio.get('codecs','')[:50]}...)")
        if not self._download_file(aud_url, aud_path, "音频流"):
            return False

        # ffmpeg转换为MP3
        mp3_path = os.path.join(output_dir, f'{safe_title}.mp3')
        print(f"  转换为MP3...")
        result = subprocess.run(
            ['ffmpeg', '-y', '-i', aud_path, '-vn', '-acodec', 'libmp3lame',
             '-q:a', '2', mp3_path],
            capture_output=True, text=True
        )

        if result.returncode != 0:
            print(f"  ffmpeg转换失败: {result.stderr[:200]}")
            return False

        # 清理临时文件
        os.remove(aud_path)

        print(f"  完成: {mp3_path}")
        return True


def check_ffmpeg():
    """检查ffmpeg是否可用"""
    try:
        r = subprocess.run(['ffmpeg', '-version'], capture_output=True, text=True, timeout=5)
        if r.returncode == 0:
            # 提取版本号
            ver = r.stdout.split('\n')[0] if r.stdout else 'unknown'
            print(f"  ffmpeg: {ver[:60]}")
            return True
    except FileNotFoundError:
        print(f"  ffmpeg 未安装！")
        print(f"  请下载 ffmpeg: https://ffmpeg.org/download.html")
        print(f"  并将其添加到系统 PATH 环境变量中")
        return False
    except Exception as e:
        print(f"  ffmpeg 检查失败: {e}")
        return False
    return True


def main():
    print("=== B站视频/音频下载器 ===\n")

    if not check_ffmpeg():
        print("\n请先安装ffmpeg后再运行此脚本")
        return

    cookies_file = 'cookies.txt'
    cookies = None
    if os.path.exists(cookies_file):
        with open(cookies_file, 'r', encoding='utf-8') as f:
            cookies = f.read().strip()

    downloader = BilibiliVideoDownloader(cookies)

    input_file = 'video_urls.txt'
    if not os.path.exists(input_file):
        print(f"错误：未找到 {input_file}")
        return

    with open(input_file, 'r', encoding='utf-8') as f:
        urls = [line.strip() for line in f if line.strip()]

    if not urls:
        print("错误：video_urls.txt 为空")
        return

    for url in urls:
        bvid, page = downloader.parse_url(url)
        if not bvid:
            print(f"无法解析: {url}")
            continue

        label = f"P{page}" if page else ""
        print(f"\n处理: {url}")

        # 下载视频(MP4)
        print(f"\n[MODE: 视频]")
        downloader.download_video(bvid, page=page)

        # 下载音频(MP3)
        print(f"\n[MODE: 音频]")
        downloader.download_audio(bvid, page=page)

        time.sleep(2)

    print("\n=== 全部完成 ===")


if __name__ == '__main__':
    main()
