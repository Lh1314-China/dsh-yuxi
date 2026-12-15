# -*- coding: utf-8 -*-
"""鲸汐 TTS：一句话 → mp3。只合成，不播放（浏览器 <audio> 播）。

用法（由 dsh-yuxi 插件调用；正文走 stdin，避免中文 argv 被转成 ????）：
  python yuxi_tts.py --out <out.mp3> --engine volc|edge --voice <name>
      --rate <int> --pitch <+0Hz> --volc-config <path>
输出最后一行是 JSON：{"ok": true, "path": "...", "ms": 1234} 或 {"ok": false, "error": "..."}
"""
import argparse
import asyncio
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

VOLC_URL = "https://openspeech.bytedance.com/api/v3/tts/unidirectional"


def emit(payload, code=0):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    sys.exit(code)


def synth_edge(out, voice, rate, pitch, text):
    import edge_tts

    async def run():
        comm = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)
        await comm.save(out)

    asyncio.run(run())
    if not os.path.exists(out) or os.path.getsize(out) < 128:
        raise RuntimeError("edge-tts 合成结果为空")


def synth_volc(out, cfg_path, speaker, speech_rate, text):
    with open(cfg_path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    if not cfg.get("appid") or not cfg.get("access_key"):
        raise RuntimeError("volc 配置缺 appid / access_key")
    body = {
        "req_params": {
            "text": text,
            "speaker": speaker or cfg.get("speaker"),
            "audio_params": {
                "format": "mp3",
                "sample_rate": 24000,
                "speech_rate": int(speech_rate),
            },
        }
    }
    req = urllib.request.Request(
        cfg.get("url") or VOLC_URL,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "X-Api-App-Id": str(cfg["appid"]),
            "X-Api-Access-Key": str(cfg["access_key"]),
            "X-Api-Resource-Id": cfg.get("resource_id", "seed-tts-2.0"),
            "X-Api-Request-Id": str(uuid.uuid4()),
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        resp = urllib.request.urlopen(req, timeout=120)
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8", "replace")
        except Exception:
            pass
        detail = ""
        try:
            obj = json.loads(body)
            code = obj.get("code")
            msg = obj.get("message") or obj.get("msg")
            if code is not None or msg:
                detail = " (code=%s: %s)" % (code, msg)
            else:
                detail = " " + body[:200]
        except Exception:
            detail = (" " + body[:200]) if body else ""
        raise RuntimeError("火山 HTTP %s%s" % (e.code, detail))
    parts = []
    err_code = None
    err_msg = ""
    for line in resp.read().decode("utf-8", "replace").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if obj.get("data"):
            parts.append(obj["data"])
        elif obj.get("message"):
            err_code = obj.get("code")
            err_msg = str(obj.get("message"))
    if not parts:
        detail = " (code=%s: %s)" % (err_code, err_msg) if err_msg else ""
        raise RuntimeError("火山没有返回音频" + detail)
    with open(out, "wb") as f:
        f.write(base64.b64decode("".join(parts)))
    if os.path.getsize(out) < 128:
        raise RuntimeError("火山返回的音频是空的")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--engine", default="volc")
    ap.add_argument("--voice", default="")
    ap.add_argument("--rate", type=int, default=8)
    ap.add_argument("--pitch", default="+0Hz")
    ap.add_argument("--volc-config", default="")
    args = ap.parse_args()

    text = sys.stdin.read().strip() if not sys.stdin.isatty() else ""
    if not text:
        emit({"ok": False, "error": "没有要念的字"}, 2)
    if len(text) > 800:
        emit({"ok": False, "error": "文字太长（最多 800 字）"}, 2)

    started = time.time()
    engine = args.engine
    try:
        if engine == "volc":
            if not args.volc_config or not os.path.exists(args.volc_config):
                emit({"ok": False, "error": "找不到豆包语音配置（在鲸汐面板里设置 volc.json 路径）"}, 2)
            synth_volc(args.out, args.volc_config, args.voice, args.rate, text)
        elif engine == "edge":
            rate = "%+d%%" % int(args.rate)
            pitch = (args.pitch or "+0Hz").replace("HZ", "Hz").replace("hz", "Hz")
            synth_edge(args.out, args.voice or "zh-CN-XiaoyiNeural", rate, pitch, text)
        else:
            emit({"ok": False, "error": "不认识的引擎：%s（只支持 volc / edge）" % engine}, 2)
    except Exception as exc:  # noqa: BLE001
        emit({"ok": False, "error": "%s: %s" % (type(exc).__name__, str(exc)[:300])}, 1)

    emit({"ok": True, "path": args.out, "ms": int((time.time() - started) * 1000)})


if __name__ == "__main__":
    main()
