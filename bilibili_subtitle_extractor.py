import urllib.request
import json
import hashlib
import time
import re
import os

class BilibiliSubtitleExtractor:
    def __init__(self, cookies=None):
        self.headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Referer': 'https://www.bilibili.com/',
        }
        if cookies:
            self.headers['Cookie'] = cookies
        self._mixin_key = None
        self._get_mixin_key()

    def _get_mixin_key(self):
        """从nav接口获取wbi签名的mixin_key"""
        url = 'https://api.bilibili.com/x/web-interface/nav'
        try:
            req = urllib.request.Request(url, headers=self.headers)
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode('utf-8'))
                if data['code'] == 0:
                    wbi_img = data['data'].get('wbi_img')
                    if wbi_img:
                        img_url = wbi_img['img_url']
                        sub_url = wbi_img['sub_url']
                        # 从URL提取key
                        img_key = img_url.split('/')[-1].replace('.png', '')
                        sub_key = sub_url.split('/')[-1].replace('.png', '')
                        combined = img_key + sub_key
                        order = [10, 18, 20, 22, 26, 28, 30, 36, 40, 42, 44, 4, 46, 48, 50, 52, 12, 54, 56, 58, 60, 6, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80]
                        self._mixin_key = ''.join(combined[i] for i in order if i < len(combined))
                        print(f"  [wbi key: {self._mixin_key}]")
                        return
        except Exception as e:
            print(f"  [wbi key获取失败: {e}]")
        self._mixin_key = None

    def _wbi_sign(self, params):
        if not self._mixin_key:
            return params
        params['wts'] = int(time.time())
        sorted_keys = sorted(params.keys())
        query = '&'.join(f'{k}={params[k]}' for k in sorted_keys)
        sign = hashlib.md5((query + self._mixin_key).encode()).hexdigest()
        params['w_rid'] = sign
        return params

    def _make_request(self, url, params=None, raw=False):
        if params is not None and self._mixin_key:
            signed = self._wbi_sign(params.copy())
            query = urllib.parse.urlencode(signed)
            url = url + '?' + query
        elif params is not None:
            query = urllib.parse.urlencode(params)
            url = url + '?' + query
        req = urllib.request.Request(url, headers=self.headers)
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = resp.read()
                if raw:
                    return data
                return json.loads(data.decode('utf-8'))
        except Exception as e:
            print(f"  请求失败: {e}")
            return None

    def parse_url(self, url):
        """解析URL，返回 (bvid, page)"""
        m = re.search(r'/video/(BV[a-zA-Z0-9]+)', url)
        bvid = m.group(1) if m else None
        page_match = re.search(r'[?&]p=(\d+)', url)
        page = int(page_match.group(1)) if page_match else None
        return bvid, page

    def get_video_info(self, bvid):
        url = 'https://api.bilibili.com/x/web-interface/view'
        data = self._make_request(url, {'bvid': bvid})
        if data and data['code'] == 0:
            return data['data']
        return None

    def get_subtitle(self, bvid, output_file, page=None):
        """获取视频AI字幕，返回 True/False。
        page: 分P页码（从1开始），默认为第一P
        """
        video_info = self.get_video_info(bvid)
        if not video_info:
            print(f"  无法获取视频信息")
            return False

        # 获取指定分P的cid
        cid = None
        page_title = ''
        if page and page > 1:
            pages = video_info.get('pages', [])
            target = next((p for p in pages if p['page'] == page), None)
            if target:
                cid = target['cid']
                page_title = target.get('part', f'P{page}')
            else:
                print(f"  未找到第{page}P")
                return False
        else:
            cid = video_info['cid']

        title = video_info.get('title', bvid)
        if page_title:
            print(f"  视频: {title}")
            print(f"  分P: P{page} - {page_title}")
        else:
            print(f"  视频: {title}")

        url = 'https://api.bilibili.com/x/player/wbi/v2'
        player_data = self._make_request(url, {'bvid': bvid, 'cid': cid})
        if not player_data or player_data['code'] != 0:
            print(f"  获取播放器信息失败")
            return False

        subtitle_info = player_data['data'].get('subtitle', {})
        subtitles = subtitle_info.get('subtitles', [])

        if not subtitles:
            print(f"  该视频没有AI字幕")
            return False

        print(f"  找到 {len(subtitles)} 个字幕轨")
        result = []

        for sub in subtitles:
            lan = sub.get('lan_doc', sub.get('lan', '未知'))
            sub_url = sub.get('subtitle_url', '')
            if not sub_url:
                continue
            if sub_url.startswith('//'):
                sub_url = 'https:' + sub_url

            print(f"  下载 [{lan}] 字幕...")
            sub_data = self._make_request(sub_url)
            if not sub_data:
                print(f"    下载失败，尝试带Referer重试...")
                # 字幕下载可能需要特殊的Referer
                save_headers = self.headers.copy()
                self.headers['Referer'] = f'https://www.bilibili.com/video/{bvid}/'
                sub_data = self._make_request(sub_url)
                self.headers = save_headers
                if not sub_data:
                    continue

            body = sub_data.get('body', [])
            lines = []
            for item in body:
                lines.append({
                    'from': item.get('from', 0),
                    'to': item.get('to', 0),
                    'content': item.get('content', ''),
                })

            result.append({'lan': lan, 'lines': lines})

        if not result:
            print(f"  字幕内容为空")
            return False

        base_name = output_file.rsplit('.', 1)[0] if '.' in output_file else output_file

        def fmt(sec):
            h = int(sec // 3600)
            m = int((sec % 3600) // 60)
            s = int(sec % 60)
            ms = int((sec % 1) * 1000)
            return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"

        for sub_info in result:
            lan = sub_info['lan']
            lines = sub_info['lines']
            srt_file = f"{base_name}_{lan}.srt"
            with open(srt_file, 'w', encoding='utf-8') as f:
                for i, line in enumerate(lines, 1):
                    f.write(f"{i}\n")
                    f.write(f"{fmt(line['from'])} --> {fmt(line['to'])}\n")
                    f.write(f"{line['content']}\n\n")
            print(f"    -> {srt_file} ({len(lines)} 条)")

        txt_file = f"{base_name}_纯文本.txt"
        with open(txt_file, 'w', encoding='utf-8') as f:
            for sub_info in result:
                f.write(f"=== {sub_info['lan']} ===\n")
                for line in sub_info['lines']:
                    f.write(f"{line['content']}\n")
                f.write("\n")
        print(f"    -> {txt_file}")

        return True

def main():
    print("=== B站AI字幕提取器 ===\n")

    cookies_file = 'cookies.txt'
    cookies = None
    if os.path.exists(cookies_file):
        with open(cookies_file, 'r', encoding='utf-8') as f:
            cookies = f.read().strip()

    extractor = BilibiliSubtitleExtractor(cookies)

    input_file = 'video_urls.txt'
    if not os.path.exists(input_file):
        print(f"错误：未找到 {input_file}")
        return

    with open(input_file, 'r', encoding='utf-8') as f:
        urls = [line.strip() for line in f if line.strip()]

    if not urls:
        print("错误：video_urls.txt 为空")
        return

    output_dir = 'subtitles'
    if not os.path.exists(output_dir):
        os.makedirs(output_dir)

    for url in urls:
        bvid, page = extractor.parse_url(url)
        if not bvid:
            print(f"无法提取BV号: {url}")
            continue
        if page:
            print(f"处理: {bvid} (P{page})")
            output_file = os.path.join(output_dir, f'{bvid}_P{page}')
        else:
            print(f"处理: {bvid}")
            output_file = os.path.join(output_dir, bvid)
        success = extractor.get_subtitle(bvid, output_file, page=page)
        print(f"结果: {'成功' if success else '无字幕/失败'}\n")
        time.sleep(2)

if __name__ == '__main__':
    main()