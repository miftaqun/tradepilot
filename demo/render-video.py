#!/usr/bin/env python3
"""Render demo/tradepilot-demo.mp4 from demo/session-transcript.txt.

Pipeline: PIL renders a title card, a scrolling terminal replay of the
recorded session, and a closing card as PNG frames; ffmpeg (libx264)
assembles them into a 1080p MP4. No audio.

Usage: python3 demo/render-video.py [transcript] [out.mp4]
"""
import os
import subprocess
import sys
import textwrap

from PIL import Image, ImageDraw, ImageFont

W, H = 1920, 1080
BG = (11, 14, 20)
FG = (214, 222, 235)
DIM = (120, 130, 150)
GREEN = (126, 231, 135)
CYAN = (121, 192, 255)
YELLOW = (240, 200, 90)
WHITE = (240, 246, 252)

FONT_MONO = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
FONT_MONO_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"
FONT_SANS_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"

TERM_SIZE = 25
LINE_H = 37
MARGIN_X = 46
MARGIN_Y = 42
VISIBLE = (H - 2 * MARGIN_Y) // LINE_H  # lines on screen at once
WRAP = 118

FRAMES_DIR = "/tmp/tp-frames"


def load_lines(path):
    raw = open(path, encoding="utf-8").read().splitlines()
    out = []
    for line in raw:
        if len(line) <= WRAP:
            out.append(line)
        else:
            out.extend(textwrap.wrap(line, WRAP, subsequent_indent="    ") or [""])
    return out


def line_color(line):
    if line.startswith("$"):
        return GREEN
    if line.startswith("==="):
        return DIM
    if line.startswith("Part ") or line.startswith("TradePilot —"):
        return CYAN
    if "broadcast:" in line or "simulation of the exact swap tx: OK" in line:
        return YELLOW
    if line.startswith("---"):
        return CYAN
    return FG


def card(draw_fn):
    img = Image.new("RGB", (W, H), BG)
    draw_fn(ImageDraw.Draw(img))
    return img


def title_card():
    def draw(d):
        t = ImageFont.truetype(FONT_SANS_BOLD, 110)
        s = ImageFont.truetype(FONT_SANS, 44)
        small = ImageFont.truetype(FONT_SANS, 34)
        d.text((120, 330), "TradePilot", font=t, fill=WHITE)
        d.text((124, 480), "A conversational AI trading agent", font=s, fill=CYAN)
        d.text((124, 545), "on HSK Chain testnet", font=s, fill=CYAN)
        d.text((124, 660), "HSK Chain Horizon Hackathon — AI Agent Trading track", font=small, fill=FG)
        d.text((124, 720), "Live end-to-end demo · testnet only (chainId 133)", font=small, fill=DIM)
    return card(draw)


def closing_card():
    lines = [
        ("What you saw", None, 54, WHITE),
        ("", None, 20, FG),
        ("•  Plain-language questions answered from live chain state", None, 36, FG),
        ("•  A natural-language instruction retuned the risk layer", None, 36, FG),
        ("     (bounded, validated and logged)", None, 36, DIM),
        ("•  Agent cycle: EMA signal → risk verdict → dry-run preview", None, 36, FG),
        ("•  Live swaps: exact-amount approval → QuoterV2 quote", None, 36, FG),
        ("     → eth_call simulation → broadcast", None, 36, FG),
        ("•  Results verified on-chain and on the block explorer", None, 36, FG),
        ("", None, 20, FG),
        ("TradePilot — HSK Chain testnet only. No real funds.", None, 36, YELLOW),
    ]

    def draw(d):
        y = 190
        for text, _, size, color in lines:
            f = ImageFont.truetype(FONT_SANS_BOLD if size > 40 else FONT_SANS, size)
            d.text((120, y), text, font=f, fill=color)
            y += int(size * 1.55)
    return card(draw)


def terminal_frame(lines_shown):
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    font = ImageFont.truetype(FONT_MONO, TERM_SIZE)
    view = lines_shown[-VISIBLE:]
    y = MARGIN_Y
    for line in view:
        d.text((MARGIN_X, y), line, font=font, fill=line_color(line))
        y += LINE_H
    return img


def main():
    transcript = sys.argv[1] if len(sys.argv) > 1 else "demo/session-transcript.txt"
    out_mp4 = sys.argv[2] if len(sys.argv) > 2 else "demo/tradepilot-demo.mp4"
    lines = load_lines(transcript)
    os.makedirs(FRAMES_DIR, exist_ok=True)
    for f in os.listdir(FRAMES_DIR):
        os.remove(os.path.join(FRAMES_DIR, f))

    entries = []  # (png_path, duration_seconds)
    idx = 0

    def add(img, dur):
        nonlocal idx
        p = os.path.join(FRAMES_DIR, f"f{idx:04d}.png")
        img.save(p)
        entries.append((p, dur))
        idx += 1

    add(title_card(), 6.0)

    shown = []
    for line in lines:
        shown.append(line)
        dur = 0.92
        if line.startswith("==="):
            dur += 1.4
        elif line.startswith("Part "):
            dur += 1.2
        elif line.startswith("$"):
            dur += 0.45
        elif "broadcast:" in line:
            dur += 0.8
        elif "simulation of the exact swap tx: OK" in line:
            dur += 0.7
        add(terminal_frame(shown), dur)
    # Hold the final screen a moment before the closing card.
    entries[-1] = (entries[-1][0], entries[-1][1] + 2.5)

    add(closing_card(), 10.0)

    concat = os.path.join(FRAMES_DIR, "concat.txt")
    with open(concat, "w") as fh:
        for p, dur in entries:
            fh.write(f"file '{p}'\nduration {dur:.2f}\n")
        fh.write(f"file '{entries[-1][0]}'\n")  # concat demuxer needs last file repeated

    total = sum(d for _, d in entries)
    print(f"frames={len(entries)} planned_duration={total:.1f}s")

    cmd = [
        "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", concat,
        "-vf", "fps=30,format=yuv420p", "-c:v", "libx264",
        "-preset", "medium", "-crf", "20", "-movflags", "+faststart",
        out_mp4,
    ]
    subprocess.run(cmd, check=True)
    print("wrote", out_mp4)


if __name__ == "__main__":
    main()
