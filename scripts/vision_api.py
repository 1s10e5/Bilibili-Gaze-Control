#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
vision_api.py — 本地图片理解工具（阿里云百炼优先，小米 MiMo 兜底）

用途：
  在开发阶段对图片做识别/分类/描述（如 B 站封面广告识别样本验证、AI 标签建议）。
  注意：这只是开发工具，不参与扩展运行时的过滤链路；AI 建议永远需要用户确认。

用法示例：
  python scripts/vision_api.py cover.jpg
  python scripts/vision_api.py cover.jpg --prompt "这张封面是否像营销广告？只回答 是/否"
  python scripts/vision_api.py https://i0.hdslb.com/bfs/archive/xxx.jpg --json
  python scripts/vision_api.py a.jpg b.jpg --prompt "比较这两张图片"
  python scripts/vision_api.py cover.jpg --provider xiaomi          # 强制小米
  python scripts/vision_api.py cover.jpg --provider alibaba --model qwen-vl-max
  python scripts/vision_api.py --list-models                        # 查看模型与价格

API Key 来源（按优先级）：
  1. 环境变量 ALIBABA_API_KEY / MIMO_API_KEY
  2. 项目根目录 key.txt（自动解析"阿里云百炼：sk-..." / "小米：sk-..."两行）

⚠ 安全提示：
  - key.txt 含真实密钥，不要提交到 git，也不要分享给他人。
  - 本地图片以 base64 上传到所选云服务商，调用即产生费用与隐私暴露，请按需使用。

模型与价格（元/千 token，近似值，以各家控制台为准）：
  阿里云百炼（dashscope.aliyuncs.com/compatible-mode/v1）：
    qwen-vl-plus          输入 0.0015  输出 0.0030  （默认，性价比优先）
    qwen-vl-max           输入 0.0016  输出 0.0096  （效果更好，价格略高）
    qwen2.5-vl-7b-instruct 输入 0.0004 输出 0.0016  （更便宜，效果一般）
  小米 MiMo（api.xiaomimimo.com/v1）：
    mimo-v2.5             输入 0.0010  输出 0.0020  （兜底，仅此一个多模态模型）
"""

import argparse
import base64
import json
import mimetypes
import os
import sys
import urllib.error
import urllib.request

# 统一 UTF-8 输出，避免 Windows 终端 GBK 编码报错
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEY_FILE = os.path.join(ROOT, "key.txt")

MAX_BASE64_BYTES = 25 * 1024 * 1024  # 本地限制 25MB（接口上限 50MB）

PROVIDERS = {
    "alibaba": {
        "name": "阿里云百炼",
        "endpoint": "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
        "default_model": "qwen-vl-plus",
        "env_keys": ["ALIBABA_API_KEY", "DASHSCOPE_API_KEY"],
        "key_file_label": "阿里云百炼",
    },
    "xiaomi": {
        "name": "小米 MiMo",
        "endpoint": "https://api.xiaomimimo.com/v1/chat/completions",
        "default_model": "mimo-v2.5",
        "env_keys": ["MIMO_API_KEY", "XIAOMI_API_KEY"],
        "key_file_label": "小米",
    },
}

# 元/千 token，估算用（近似值）
MODEL_PRICES = {
    "qwen-vl-plus": {"input": 0.0015, "output": 0.0030},
    "qwen-vl-max": {"input": 0.0016, "output": 0.0096},
    "qwen2.5-vl-7b-instruct": {"input": 0.0004, "output": 0.0016},
    "mimo-v2.5": {"input": 0.0010, "output": 0.0020},
}


def eprint(*args, **kwargs):
    print(*args, file=sys.stderr, **kwargs)


def load_keys_from_file():
    """解析项目根目录 key.txt（UTF-8 优先，GB18030 兜底）。"""
    if not os.path.isfile(KEY_FILE):
        return {}
    raw = None
    for enc in ("utf-8", "gb18030"):
        try:
            with open(KEY_FILE, "r", encoding=enc) as f:
                raw = f.read()
            break
        except (UnicodeDecodeError, OSError):
            continue
    if raw is None:
        return {}
    keys = {}
    for line in raw.splitlines():
        line = line.strip()
        for pid, cfg in PROVIDERS.items():
            label = cfg["key_file_label"]
            if line.startswith(label) and "sk-" in line:
                key = line.split("sk-", 1)[1].strip()
                keys[pid] = "sk-" + key
    return keys


def get_api_key(provider):
    cfg = PROVIDERS[provider]
    for env_name in cfg["env_keys"]:
        v = os.environ.get(env_name, "").strip()
        if v:
            return v
    keys = load_keys_from_file()
    return keys.get(provider, "")


def mime_for(path):
    m = mimetypes.guess_type(path)[0]
    return m or "image/jpeg"


def encode_image(path):
    size = os.path.getsize(path)
    if size > MAX_BASE64_BYTES:
        raise RuntimeError("图片超过 25MB 本地限制: %s" % path)
    with open(path, "rb") as f:
        data = base64.b64encode(f.read()).decode("ascii")
    return "data:%s;base64,%s" % (mime_for(path), data)


def build_payload(model, prompt, image_inputs, max_tokens):
    content = []
    for src in image_inputs:
        content.append({"type": "image_url", "image_url": {"url": src}})
    content.append({"type": "text", "text": prompt})
    return {
        "model": model,
        "messages": [{"role": "user", "content": content}],
        "max_completion_tokens": max_tokens,
    }


def call_api(provider, model, payload, timeout):
    cfg = PROVIDERS[provider]
    key = get_api_key(provider)
    if not key:
        raise RuntimeError(
            "未找到 %s 的 API Key（请设置环境变量 %s 或补全 key.txt）"
            % (cfg["name"], " / ".join(cfg["env_keys"]))
        )
    req = urllib.request.Request(
        cfg["endpoint"],
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + key,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def estimate_cost(model, usage):
    price = MODEL_PRICES.get(model)
    if not price or not usage:
        return None
    pt = usage.get("prompt_tokens") or 0
    ct = usage.get("completion_tokens") or 0
    return (pt / 1000.0) * price["input"] + (ct / 1000.0) * price["output"]


def fmt_usage(usage):
    if not usage:
        return "无 usage"
    parts = []
    for k in ("prompt_tokens", "completion_tokens", "total_tokens"):
        if k in usage:
            parts.append("%s=%d" % (k, usage[k]))
    det = usage.get("prompt_tokens_details") or {}
    if det.get("image_tokens"):
        parts.append("image_tokens=%d" % det["image_tokens"])
    return " ".join(parts)


def run(args):
    inputs = []
    for item in args.images:
        if item.startswith(("http://", "https://", "data:")):
            inputs.append(item)
        else:
            if not os.path.isfile(item):
                raise RuntimeError("图片文件不存在: %s" % item)
            inputs.append(encode_image(item))
    if not inputs:
        raise RuntimeError("没有可用的图片输入")

    providers = ["alibaba", "xiaomi"] if args.provider == "auto" else [args.provider]
    last_err = None
    for pid in providers:
        cfg = PROVIDERS[pid]
        model = args.model or cfg["default_model"]
        payload = build_payload(model, args.prompt, inputs, args.max_tokens)
        if args.verbose:
            eprint("[vision] 尝试 %s / %s ..." % (cfg["name"], model))
        try:
            data = call_api(pid, model, payload, args.timeout)
            return summarize(pid, model, data, args)
        except urllib.error.HTTPError as e:
            body = ""
            try:
                body = e.read().decode("utf-8", "replace")[:800]
            except Exception:  # noqa: BLE001
                pass
            last_err = e
            eprint("[vision] %s HTTP %s：%s\n%s" % (cfg["name"], e.code, e.reason, body))
            if pid == "xiaomi":
                break
        except Exception as e:  # noqa: BLE001 —— 兜底链需要捕获一切错误
            last_err = e
            eprint("[vision] %s 调用失败：%s" % (cfg["name"], e))
            if pid == "xiaomi":
                break
    raise RuntimeError("所有提供方均失败，最后错误：%s" % last_err)


def summarize(provider, model, data, args):
    try:
        choice = data["choices"][0]
        msg = choice.get("message", {})
        content = msg.get("content") or ""
        usage = data.get("usage")
    except (KeyError, IndexError, TypeError):
        raise RuntimeError("响应格式异常: %s" % json.dumps(data, ensure_ascii=False)[:500])

    if args.json:
        out = {
            "provider": provider,
            "provider_name": PROVIDERS[provider]["name"],
            "model": model,
            "content": content,
            "reasoning_content": msg.get("reasoning_content"),
            "finish_reason": choice.get("finish_reason"),
            "usage": usage,
            "estimated_cost_cny": estimate_cost(model, usage),
        }
        text = json.dumps(out, ensure_ascii=False, indent=2)
    else:
        lines = [content]
        cost = estimate_cost(model, usage)
        lines.append(
            "---- %s · %s | %s%s"
            % (
                PROVIDERS[provider]["name"],
                model,
                fmt_usage(usage),
                " | 估算费用 ¥%.4f" % cost if cost is not None else "",
            )
        )
        text = "\n".join(lines)

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
        eprint("[vision] 结果已写入 %s" % args.out)
    else:
        print(text)
    return text


def list_models():
    print("可用模型与近似价格（元/千 token，以各家控制台为准）：")
    for pid, cfg in PROVIDERS.items():
        print("\n%s  %s" % (cfg["name"], cfg["endpoint"]))
        if pid == "alibaba":
            for m in ("qwen-vl-plus", "qwen-vl-max", "qwen2.5-vl-7b-instruct"):
                p = MODEL_PRICES[m]
                tag = "（默认）" if m == cfg["default_model"] else ""
                print("  %-22s 输入 %.4f  输出 %.4f %s" % (m, p["input"], p["output"], tag))
        else:
            m = cfg["default_model"]
            p = MODEL_PRICES[m]
            print("  %-22s 输入 %.4f  输出 %.4f （默认，图片理解仅支持此模型）" % (m, p["input"], p["output"]))


def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="vision_api.py",
        description="本地图片理解工具：阿里云百炼优先，小米 MiMo 兜底",
    )
    ap.add_argument("images", nargs="*", help="本地图片路径或 http(s) 图片 URL")
    ap.add_argument("--prompt", default="请用简洁的中文描述这张图片的主要内容。",
                    help="提问文本（默认：描述图片内容）")
    ap.add_argument("--provider", choices=["auto", "alibaba", "xiaomi"], default="auto",
                    help="提供方：auto=阿里优先小米兜底（默认）")
    ap.add_argument("--model", default="", help="覆盖模型名（默认按提供方选择）")
    ap.add_argument("--max-tokens", type=int, default=1024)
    ap.add_argument("--timeout", type=int, default=60, help="单次请求超时秒数")
    ap.add_argument("--json", action="store_true", help="输出完整 JSON")
    ap.add_argument("--out", default="", help="结果写入文件")
    ap.add_argument("--verbose", action="store_true", help="打印调用过程到 stderr")
    ap.add_argument("--list-models", action="store_true", help="列出模型与价格后退出")
    args = ap.parse_args(argv)

    if args.list_models:
        list_models()
        return 0
    if not args.images:
        ap.error("请至少提供一个图片路径或 URL（或用 --list-models 查看模型）")
    try:
        run(args)
    except RuntimeError as e:
        eprint("[vision] 错误：%s" % e)
        return 1
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8", "replace")[:500]
        except Exception:  # noqa: BLE001
            pass
        eprint("[vision] HTTP %s：%s\n%s" % (e.code, e.reason, body))
        return 1
    except urllib.error.URLError as e:
        eprint("[vision] 网络错误：%s" % e.reason)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
