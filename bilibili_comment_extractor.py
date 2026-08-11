import urllib.request
import urllib.parse
import json
import time
import os
import struct
from urllib.parse import urlparse

from google.protobuf import descriptor_pb2
from google.protobuf import descriptor_pool
from google.protobuf import message_factory

def _create_danmaku_protos():
    file_descriptor_proto = descriptor_pb2.FileDescriptorProto()
    file_descriptor_proto.name = "danmaku.proto"
    file_descriptor_proto.package = "bilibili"
    file_descriptor_proto.syntax = "proto3"

    elem_msg = file_descriptor_proto.message_type.add()
    elem_msg.name = "DanmakuElem"
    fields = [
        (1, "id", descriptor_pb2.FieldDescriptorProto.TYPE_INT64, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (2, "progress", descriptor_pb2.FieldDescriptorProto.TYPE_INT64, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (3, "mode", descriptor_pb2.FieldDescriptorProto.TYPE_INT32, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (4, "fontsize", descriptor_pb2.FieldDescriptorProto.TYPE_INT32, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (5, "color", descriptor_pb2.FieldDescriptorProto.TYPE_UINT32, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (6, "midHash", descriptor_pb2.FieldDescriptorProto.TYPE_STRING, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (7, "content", descriptor_pb2.FieldDescriptorProto.TYPE_STRING, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (8, "ctime", descriptor_pb2.FieldDescriptorProto.TYPE_INT64, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (9, "weight", descriptor_pb2.FieldDescriptorProto.TYPE_INT32, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (10, "action", descriptor_pb2.FieldDescriptorProto.TYPE_STRING, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (11, "pool", descriptor_pb2.FieldDescriptorProto.TYPE_INT32, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (12, "idStr", descriptor_pb2.FieldDescriptorProto.TYPE_INT64, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
        (13, "attr", descriptor_pb2.FieldDescriptorProto.TYPE_INT32, descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL),
    ]
    for number, name, type_, label in fields:
        field = elem_msg.field.add()
        field.number = number
        field.name = name
        field.type = type_
        field.label = label

    reply_msg = file_descriptor_proto.message_type.add()
    reply_msg.name = "DmSegMobileReply"
    field = reply_msg.field.add()
    field.number = 1
    field.name = "elems"
    field.type = descriptor_pb2.FieldDescriptorProto.TYPE_MESSAGE
    field.label = descriptor_pb2.FieldDescriptorProto.LABEL_REPEATED
    field.type_name = "DanmakuElem"

    serialized = file_descriptor_proto.SerializeToString()
    pool = descriptor_pool.Default()
    pool.AddSerializedFile(serialized)

    descriptor = pool.FindMessageTypeByName("bilibili.DmSegMobileReply")
    DmSegMobileReply = message_factory.GetMessageClass(descriptor)
    return DmSegMobileReply

DmSegMobileReply = _create_danmaku_protos()

class BilibiliExtractor:
    def __init__(self, cookies=None):
        self.headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Referer': 'https://www.bilibili.com/',
            'Accept': 'application/json, text/plain, */*',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
        }
        if cookies:
            self.headers['Cookie'] = cookies

    def _make_request(self, url, raw=False):
        req = urllib.request.Request(url, headers=self.headers)
        try:
            with urllib.request.urlopen(req, timeout=15) as response:
                data = response.read()
                if raw:
                    return data
                return json.loads(data.decode('utf-8'))
        except urllib.error.HTTPError as e:
            print(f"HTTP错误 {e.code}: {e.reason}")
            return None
        except urllib.error.URLError as e:
            print(f"URL错误: {e.reason}")
            return None
        except json.JSONDecodeError:
            print("JSON解析错误")
            return None
        except Exception as e:
            print(f"请求失败: {str(e)}")
            return None

    def extract_bvid(self, url):
        parsed = urlparse(url)
        path = parsed.path
        if '/video/' in path:
            parts = path.split('/')
            for part in parts:
                if part.startswith('BV'):
                    return part
        return None

    def get_video_info(self, bvid):
        url = f'https://api.bilibili.com/x/web-interface/view?bvid={bvid}'
        data = self._make_request(url)
        if data and data['code'] == 0:
            return data['data']
        else:
            if data:
                print(f"获取视频信息失败: {data.get('message', '未知错误')}")
            return None

    def get_comments(self, bvid, output_file):
        video_info = self.get_video_info(bvid)
        if not video_info:
            print(f"无法获取视频 {bvid} 的信息")
            return
        oid = video_info['aid']

        url = f'https://api.bilibili.com/x/v2/reply/main?oid={oid}&type=1&mode=3&next=0'
        print(f"  正在获取评论...")

        data = self._make_request(url)
        if not data:
            print("  获取评论数据失败")
            return

        if data['code'] != 0:
            error_msg = data.get('message', '未知错误')
            print(f"  获取评论失败，错误码: {data['code']}, 消息: {error_msg}")
            return

        comments = []
        self._parse_comments(data, comments)

        if not comments:
            print("  未找到评论")
            return

        with open(output_file, 'w', encoding='utf-8') as f:
            for comment in comments:
                f.write(f"用户名: {comment['user_name']}\n")
                f.write(f"评论内容: {comment['content']}\n")
                f.write(f"发布时间: {comment['time']}\n")
                f.write(f"点赞数: {comment['likes']}\n")
                f.write("-" * 50 + "\n")

        print(f"  成功提取 {len(comments)} 条评论，已保存到 {output_file}")

    def _parse_comments(self, data, comments):
        if 'data' in data and 'replies' in data['data']:
            for reply in data['data']['replies']:
                comment = {
                    'user_name': reply['member']['uname'],
                    'content': reply['content']['message'],
                    'time': time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(reply['ctime'])),
                    'likes': reply['like']
                }
                comments.append(comment)

                if 'replies' in reply and reply['replies']:
                    for sub_reply in reply['replies']:
                        sub_comment = {
                            'user_name': sub_reply['member']['uname'],
                            'content': sub_reply['content']['message'],
                            'time': time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(sub_reply['ctime'])),
                            'likes': sub_reply['like']
                        }
                        comments.append(sub_comment)

    def get_danmaku(self, bvid, output_file):
        video_info = self.get_video_info(bvid)
        if not video_info:
            print(f"  无法获取视频 {bvid} 的信息")
            return
        cid = video_info['cid']
        title = video_info.get('title', bvid)

        print(f"  视频标题: {title}")
        print(f"  正在获取弹幕(cid={cid})...")

        url = f'https://api.bilibili.com/x/v2/dm/web/seg.so?oid={cid}&type=1&segment_index=1'
        raw_data = self._make_request(url, raw=True)
        if not raw_data:
            print("  获取弹幕数据失败")
            return

        try:
            reply = DmSegMobileReply()
            reply.ParseFromString(raw_data)
        except Exception as e:
            print(f"  弹幕数据解析失败: {e}")
            return

        danmaku_list = []
        for elem in reply.elems:
            progress_ms = elem.progress
            total_seconds = progress_ms / 1000
            minutes = int(total_seconds // 60)
            seconds = int(total_seconds % 60)

            send_time_str = '未知'
            if elem.ctime:
                send_time_str = time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(elem.ctime))

            danmaku_list.append({
                'time_str': f"{minutes:02d}:{seconds:02d}",
                'progress': progress_ms,
                'content': elem.content,
                'mode': elem.mode,
                'color': elem.color,
                'send_time': send_time_str,
                'uid_hash': elem.midHash,
                'weight': elem.weight,
                'pool': elem.pool
            })

        if not danmaku_list:
            print("  未找到弹幕")
            return

        with open(output_file, 'w', encoding='utf-8') as f:
            for dm in danmaku_list:
                f.write(f"视频时间点: {dm['time_str']}\n")
                f.write(f"弹幕内容: {dm['content']}\n")
                f.write(f"发送时间: {dm['send_time']}\n")
                f.write(f"用户标识: {dm['uid_hash']}\n")
                f.write(f"颜色: #{dm['color']:06x}\n")
                f.write(f"弹幕类型: {dm['mode']}\n")
                f.write("-" * 50 + "\n")

        print(f"  成功提取 {len(danmaku_list)} 条弹幕，已保存到 {output_file}")

def main():
    input_file = 'video_urls.txt'
    output_dir = 'output'

    print("=== B站视频数据提取器 ===")
    print("说明：")
    print("1. 在 video_urls.txt 中添加B站视频URL（每行一个）")
    print("2. 运行脚本可提取 评论 + 弹幕\n")

    if not os.path.exists(input_file):
        print(f"错误：未找到输入文件 {input_file}")
        return

    if not os.path.exists(output_dir):
        os.makedirs(output_dir)

    cookies_file = 'cookies.txt'
    cookies = None
    if os.path.exists(cookies_file):
        with open(cookies_file, 'r', encoding='utf-8') as f:
            cookies = f.read().strip()
        print("已从 cookies.txt 加载Cookie")
    else:
        print("未找到 cookies.txt，将尝试匿名访问\n")

    extractor = BilibiliExtractor(cookies)

    with open(input_file, 'r', encoding='utf-8') as f:
        urls = [line.strip() for line in f if line.strip()]

    if not urls:
        print(f"错误：{input_file} 文件为空")
        return

    print(f"找到 {len(urls)} 个视频URL\n")

    for url in urls:
        print(f"正在处理: {url}")
        bvid = extractor.extract_bvid(url)
        if bvid:
            print(f"BV号: {bvid}")

            comment_file = os.path.join(output_dir, f'{bvid}_评论.txt')
            extractor.get_comments(bvid, comment_file)

            danmaku_file = os.path.join(output_dir, f'{bvid}_弹幕.txt')
            extractor.get_danmaku(bvid, danmaku_file)

            time.sleep(3)
        else:
            print(f"无法从URL中提取BV号: {url}")
        print()

    print("=== 处理完成 ===")

if __name__ == '__main__':
    main()