"""Storyboard sprite sheet: tinh toan thuan tuy dung chung cho worker (sinh anh)
va API (phat WebVTT).

Sprite sheet thay the anh thumbnail tinh trong scrubbing preview: moi HLS ban ghi
co mot file JPEG gom cac tile 160x90 xep 10 mot hang; moi tile la mot frame mau
tai thoi diem i*interval. VTT tro ve per-cue `sprite.jpg#xywh=x,y,w,h` (dung
theo phuong an YouTube), nen hover tren timeline thay khung hinh THAT tai thoi
diem do thay vi cung mot anh cho ca video.

Contract (ben kia FE cung implement dung cac hang so nay --
frontend/src/components/video-player.tsx):
  - tile: STORY_TILE_W x STORY_TILE_H (160x90, 16:9)
  - STORY_COLS = 10 tile mot hang
  - tile i: start = i*interval, end = min((i+1)*interval, duration)
    x = (i % COLS) * TILE_W, y = (i // COLS) * TILE_H
"""
from __future__ import annotations

import math
from dataclasses import dataclass

STORY_TILE_W = 160
STORY_TILE_H = 90
STORY_COLS = 10


@dataclass(frozen=True)
class StoryboardLayout:
    """Lan lay mau va kich thuoc sprite sheet cho mot ban ghi."""

    interval: float  # giua hai frame mau lien tiep (giay)
    tiles: int       # so tile thuc dung (hang cuoi co the le -> dien bang den)
    cols: int = STORY_COLS
    tile_w: int = STORY_TILE_W
    tile_h: int = STORY_TILE_H

    @property
    def rows(self) -> int:
        return max(1, math.ceil(self.tiles / self.cols))

    @property
    def sheet_width(self) -> int:
        return self.cols * self.tile_w

    @property
    def sheet_height(self) -> int:
        return self.rows * self.tile_h

    def tile_of(self, index: int) -> tuple[float, float, int, int, int]:
        """(start_seconds, x, y, w, h) cua tile thu `index`."""
        return (
            index * self.interval,
            (index % self.cols) * self.tile_w,
            (index // self.cols) * self.tile_h,
            self.tile_w,
            self.tile_h,
        )


def storyboard_layout(
    duration_seconds: float, max_tiles: int = 250, min_duration_seconds: float = 30.0
) -> StoryboardLayout | None:
    """Layout sprite sheet cho ban ghi `duration_seconds`, hoac None neu khong
    dang sinh (qua ngan -- 1 thumbnail tinh da du; duration khong hop le).

    Interval duoc chon so so tile <= max_tiles: video 3h -> 1 mau/~43s ->
    sheet 1600x2250 px, ~300KB JPEG. Gioi han nay giu ffmpeg decode nhanh va
    anh khong phao bo nho trinh duyet.
    """
    duration = float(duration_seconds or 0)
    if duration < min_duration_seconds or max_tiles < 2:
        return None
    interval = max(1.0, duration / float(max_tiles - 1))
    # tile i mau tai t = i*interval (i = 0..tiles-1) nen t luon < duration;
    # dung cong 1 se tao cue cuoi dai 0 giay khong hover duoc.
    tiles = min(max_tiles, max(1, int(duration // interval)))
    return StoryboardLayout(interval=round(interval, 6), tiles=tiles)


def format_vtt_ts(seconds: float) -> str:
    seconds = max(0.0, float(seconds))
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = seconds % 60
    return f"{h:02d}:{m:02d}:{s:06.3f}"


def storyboard_vtt_body(layout: StoryboardLayout, sprite_url: str, duration_seconds: float) -> str:
    """WebVTT: moi cue dai `interval` giay, payload la URL sprite da ky + #xywh.

    Dong chu thich `# storyboard-sheet:` cho FE biet kich thuoc sheet de tinh
    background-size khi crop tile bang CSS (media fragment #xywh trong <img>
    khong duoc Safari ho tro, nen crop o phia FE la huong duy nhat da browser).
    """
    duration = float(duration_seconds)
    out = [
        "WEBVTT",
        f"# storyboard-sheet: {layout.sheet_width}x{layout.sheet_height} "
        f"tile={layout.tile_w}x{layout.tile_h} cols={layout.cols}",
        "",
    ]
    for i in range(layout.tiles):
        start, x, y, w, h = layout.tile_of(i)
        end = min(start + layout.interval, duration) if i < layout.tiles - 1 else duration
        out.append(f"{format_vtt_ts(start)} --> {format_vtt_ts(end)}")
        out.append(f"{sprite_url}#xywh={x},{y},{w},{h}")
        out.append("")
    return "\n".join(out) + "\n"


def storyboard_ffmpeg_args(
    playlist: str, out_path: str, layout: StoryboardLayout
) -> list[str]:
    """ffmpeg: lay 1 frame mau moi `interval` giay, scale 160x90, ep thanh sheet.

    - `-skip_frame nokey` (decode option, dat TRUOC `-i`): chi giai ma keyframe.
      HLS segment co `-g` ngan nen moi segment ~1 keyframe; day la ky thuat
      fast-scrubbing chuan cua ffmpeg wiki -- quet video 3h voi toc do gan bang
      I/O thay vi giai ma toan bo ~10.800 giay frame.
    - `tile=COLSxrows`: so frame khong du so o hang cuoi duoc dien den (khong
      phai loi: cue VTT cung khong vuot `layout.tiles`).
    - JPEG (`-q:v 6`) chu khong WebP: mot file duy nhat chua hang tram frame
      nen can encoder nhanh va ho tro tren moi browser cho `background-image`.
    """
    return [
        "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "error",
        "-allowed_extensions", "ALL",
        "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
        "-skip_frame", "nokey",
        "-i", playlist,
        "-vf",
        f"fps=1/{layout.interval:.6f},"
        f"scale={layout.tile_w}:{layout.tile_h}:flags=bicubic,"
        f"tile={layout.cols}x{layout.rows}",
        "-frames:v", "1",
        "-q:v", "6",
        "-an",
        out_path,
    ]
