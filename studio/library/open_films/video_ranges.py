"""Read only MP4 metadata and AVC samples from pinned Blender Studio playlists."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import re
import struct
import time
from urllib.request import Request, urlopen


BASE = "https://video.blender.org/object-storage/streaming_playlists/hls/"
FILES = {
    "hero": ("3eb93cab-79a2-4fd5-a636-d42e5c59ddea/ad8738c4-f7bd-430a-ac57-479d4c1897cd-480", 21601471,
             "03f12fef7d8fd4e815e59d39a53163879e0c9333cc02ee40fcbea4768dbde801"),
    "charge": ("04da454b-9893-4184-98f3-248d00625efe/3a70cab5-c349-43ff-94b3-2b489d0d2eea-720", 54578863,
               "369ad0064a017512ae2dfa10cf42477aa110f77b4b6d17277969679f24c29b72"),
    "wing": ("bd0084a5-1d26-4816-ab5e-1bad9e2fb990/7913154e-e36a-4da1-acda-9b5b5ebb023a-480", 23026612,
             "bffc25e1c42d4f0dfe25c397375d59674a43d67c80b95fbee677e938eec18a9d")
}


def require(condition):
    if not condition:
        raise ValueError("Unexpected Blender Studio track layout")


def read_range(name, start, length):
    base, total, _ = FILES[name]
    stop = start + length - 1
    require(0 <= start <= stop < total and length <= 6_000_000)
    url = BASE + base + "-fragmented.mp4"
    req = Request(url, headers={"Range": f"bytes={start}-{stop}", "Accept-Encoding": "identity"})
    for attempt in range(3):
        try:
            with urlopen(req, timeout=20) as r:
                require(r.status == 206 and r.headers.get("Content-Range") == f"bytes {start}-{stop}/{total}")
                require(not r.headers.get("Content-Encoding") and int(r.headers.get("Content-Length", length)) == length)
                data = r.read(length)
                require(len(data) == length)
                return data
        except OSError:
            if attempt == 2:
                raise
            time.sleep(1 + attempt)


def uint(data, offset=0):
    return struct.unpack_from(">I", data, offset)[0]


def box(kind, data):
    return struct.pack(">I", len(data) + 8) + kind + data


def boxes(data):
    pos = 0
    while pos < len(data):
        size = uint(data, pos)
        require(8 <= size <= len(data) - pos)
        yield data[pos + 4:pos + 8], data[pos + 8:pos + size]
        pos += size


def one(data, kind):
    selected = [payload for tag, payload in boxes(data) if tag == kind]
    require(len(selected) == 1)
    return selected[0]


def video_header(data):
    require([k for k, _ in boxes(data)] == [b"ftyp", b"moov"])
    moov = one(data, b"moov")
    tracks = [t for k, t in boxes(moov) if k == b"trak"]
    require(len(tracks) == 2)
    for i, track in enumerate(tracks):
        header = one(track, b"tkhd")
        require(header[0] == 0 and uint(header, 12) == i + 1)
        handler = one(one(track, b"mdia"), b"hdlr")
        require(handler[8:12] == (b"vide" if i == 0 else b"soun"))
    require(b"avc1" in tracks[0] and b"encv" not in tracks[0])
    defaults = [t for k, t in boxes(one(moov, b"mvex")) if k == b"trex" and uint(t, 4) == 1]
    require(len(defaults) == 1)
    video = box(b"mvhd", one(moov, b"mvhd")) + box(b"trak", tracks[0])
    video += box(b"mvex", box(b"trex", defaults[0]))
    return box(b"ftyp", one(data, b"ftyp")) + box(b"moov", video)


def video_fragment(name, segment):
    size, offset = segment
    # The two sidx boxes and the moof header contain only ISO BMFF metadata.
    prefix = read_range(name, offset, 112)
    for pos in (0, 52):
        require(prefix[pos + 4:pos + 8] == b"sidx" and uint(prefix, pos) == 52)
    require(prefix[108:] == b"moof")
    n = uint(prefix, 104)
    require(16 <= n <= min(size - 112, 80_000))
    moof = read_range(name, offset + 112, n - 8)
    tracks = [t for k, t in boxes(moof) if k == b"traf"]
    require(len(tracks) == 2)
    for i, track in enumerate(tracks):
        flags = one(track, b"tfhd")
        require(uint(flags, 4) == i + 1 and uint(flags) == 0x020038)
    video = one(tracks[0], b"trun")
    other = one(tracks[1], b"trun")
    # Confirm first track uses explicit sample sizes and lies entirely before track two.
    flags = uint(video)
    require(flags in (0xe01, 0xa05, 0xa01, 0x601, 0x205, 0x201))
    step = 4 * sum(bool(flags & field) for field in [0x200, 0x400, 0x800])
    start = 12 + (4 if flags & 4 else 0)
    require(len(video) == start + uint(video, 4) * step)
    count = sum(uint(video, pos) for pos in range(start, len(video), step))
    require(uint(other) & 1 and uint(video, 8) == n + 8 and n + 8 + count == uint(other, 8))
    require(104 + n + 8 + count <= size)
    # Write a fresh single-track container, adjusting only the offset to its video bytes.
    require([k for k, _ in boxes(tracks[0])] == [b"tfhd", b"tfdt", b"trun"])
    fragment = box(b"mfhd", one(moof, b"mfhd"))
    header = box(b"tfhd", one(tracks[0], b"tfhd")) + box(b"tfdt", one(tracks[0], b"tfdt"))
    new_offset = 24 + len(fragment) + len(tracks[0])
    adjusted = video[:8] + struct.pack(">I", new_offset) + video[12:]
    head = box(b"moof", fragment + box(b"traf", header + box(b"trun", adjusted)))
    require(len(head) + 8 == new_offset)
    samples = read_range(name, offset + 104 + n + 8, count)
    return head + box(b"mdat", samples)


def index(name):
    base, _, digest = FILES[name]
    with urlopen(BASE + base + ".m3u8", timeout=20) as r:
        playlist = r.read(32768)
    require(hashlib.sha256(playlist).hexdigest() == digest)
    text = playlist.decode("ascii")
    require("#EXT-X-KEY:" not in text)
    size = int(re.search('BYTERANGE="([0-9]+)@0"', text)[1])
    segments = [tuple(map(int, m)) for m in re.findall("#EXT-X-BYTERANGE:([0-9]+)@([0-9]+)", text)]
    require(size < 4096 and segments[0][1] == size)
    header = video_header(read_range(name, 0, size))
    return header, segments[:-1]


def download(name, output):
    header, segments = index(name)
    with ThreadPoolExecutor(max_workers=3) as pool:
        output.write(header)
        for fragment in pool.map(lambda s: video_fragment(name, s), segments):
            output.write(fragment)
