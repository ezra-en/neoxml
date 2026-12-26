import { describe, expect, test } from "bun:test";
import {
  OpcPackage,
  Presentation,
  buildSlideScene,
  crc32,
  writeZip,
  type ZipWriteEntry,
} from "../src/index.ts";
import {
  extractSlideMedia,
  mediaAt,
  type SlideMediaCue,
} from "../src/media/media.ts";
import { DomMediaStore } from "../src/media/dom.ts";

const encoder = new TextEncoder();

function zipEntry(name: string, content: string | Uint8Array): ZipWriteEntry {
  const data = typeof content === "string" ? encoder.encode(content) : content;
  return {
    name,
    method: 0,
    crc32: crc32(data),
    uncompressedSize: data.byteLength,
    compressedData: data,
  };
}

function buildPptx(parts: Record<string, string | Uint8Array>): Uint8Array {
  return writeZip(
    Object.entries(parts).map(([name, content]) => zipEntry(name, content)),
  );
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Default Extension="mp4" ContentType="video/mp4"/>
<Default Extension="mp3" ContentType="audio/mpeg"/>
<Default Extension="wav" ContentType="audio/wav"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`;

const PRESENTATION = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>
<p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`;

const PRESENTATION_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`;

const SLIDE_HEADER =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
  'xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main">';

const SP_TREE_STUB =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
  '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

const VIDEO_PIC = `<p:pic>
  <p:nvPicPr>
    <p:cNvPr id="2" name="Video Clip"/>
    <p:cNvPicPr/>
    <p:nvPr>
      <a:videoFile r:link="rId2"/>
      <p:extLst><p:ext uri="{DAA4B4D4-6D71-4841-9C94-3DE7FCFB9230}">
        <p14:media r:embed="rId1"/>
      </p:ext></p:extLst>
    </p:nvPr>
  </p:nvPicPr>
  <p:blipFill><a:blip r:embed="rId4"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
  <p:spPr>
    <a:xfrm><a:off x="381000" y="381000"/><a:ext cx="4572000" cy="2571750"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
  </p:spPr>
</p:pic>`;

const AUDIO_SP = `<p:sp>
  <p:nvSpPr>
    <p:cNvPr id="3" name="Audio Track"/>
    <p:cNvSpPr/>
    <p:nvPr><a:audioFile r:link="rId3"/></p:nvPr>
  </p:nvSpPr>
  <p:spPr>
    <a:xfrm><a:off x="762000" y="3810000"/><a:ext cx="952500" cy="952500"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
  </p:spPr>
</p:sp>`;

const BROKEN_PIC = (id: number, relId: string): string => `<p:pic>
  <p:nvPicPr>
    <p:cNvPr id="${id}" name="Broken ${id}"/>
    <p:cNvPicPr/>
    <p:nvPr><a:videoFile r:link="${relId}"/></p:nvPr>
  </p:nvPicPr>
  <p:blipFill><a:blip r:embed="rId4"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
  <p:spPr>
    <a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
  </p:spPr>
</p:pic>`;

const SLIDE1_TIMING = `<p:timing><p:tnLst><p:par>
  <p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>
    <p:par><p:cTn id="10" fill="hold">
      <p:stCondLst><p:cond delay="100"/></p:stCondLst>
      <p:childTnLst>
        <p:video><p:cMediaNode vol="60000">
          <p:cTn id="20" dur="4000" repeatCount="indefinite" fill="hold">
            <p:stCondLst><p:cond delay="500"/></p:stCondLst>
          </p:cTn>
          <p:tgtEl><p:spTgt spid="2"/></p:tgtEl>
        </p:cMediaNode></p:video>
        <p:audio><p:cMediaNode vol="25000" trimStart="100" trimEnd="1600">
          <p:cTn id="21" fill="hold">
            <p:stCondLst><p:cond delay="1000"/></p:stCondLst>
          </p:cTn>
          <p:tgtEl><p:spTgt spid="3"/></p:tgtEl>
        </p:cMediaNode></p:audio>
        <p:audio><p:cMediaNode>
          <p:cTn id="22">
            <p:stCondLst><p:cond delay="0"/></p:stCondLst>
          </p:cTn>
          <p:tgtEl><p:sndTgt r:embed="rId7" name="chime.wav"/></p:tgtEl>
        </p:cMediaNode></p:audio>
      </p:childTnLst>
    </p:cTn></p:par>
  </p:childTnLst></p:cTn>
</p:par></p:tnLst></p:timing>`;

const SLIDE1_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2007/relationships/media" Target="../media/clip.mp4"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/video" Target="../media/clip.mp4"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio" Target="../media/audio.mp3"/>
<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/poster.png"/>
<Relationship Id="rId6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/video" Target="../media/extra.mp4"/>
<Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio" Target="../media/chime.wav"/>
<Relationship Id="rId8" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/video" Target="../media/missing.mp4"/>
</Relationships>`;

const SLIDE1_XML =
  SLIDE_HEADER +
  `<p:cSld><p:spTree>${SP_TREE_STUB}${VIDEO_PIC}${AUDIO_SP}${BROKEN_PIC(4, "rId99")}${BROKEN_PIC(5, "rId8")}</p:spTree></p:cSld>` +
  SLIDE1_TIMING +
  "</p:sld>";

const SLIDE2_XML =
  SLIDE_HEADER +
  `<p:cSld><p:spTree>${SP_TREE_STUB}</p:spTree></p:cSld></p:sld>`;

function syntheticDeck(extra: Record<string, string | Uint8Array> = {}): Uint8Array {
  return buildPptx({
    "[Content_Types].xml": CONTENT_TYPES,
    "_rels/.rels": ROOT_RELS,
    "ppt/presentation.xml": PRESENTATION,
    "ppt/_rels/presentation.xml.rels": PRESENTATION_RELS,
    "ppt/slides/slide1.xml": SLIDE1_XML,
    "ppt/slides/_rels/slide1.xml.rels": SLIDE1_RELS,
    "ppt/slides/slide2.xml": SLIDE2_XML,
    "ppt/media/clip.mp4": new Uint8Array([1, 2, 3, 4]),
    "ppt/media/audio.mp3": new Uint8Array([5, 6, 7]),
    "ppt/media/poster.png": new Uint8Array([8, 9]),
    "ppt/media/extra.mp4": new Uint8Array([10, 11]),
    "ppt/media/chime.wav": new Uint8Array([12, 13]),
    ...extra,
  });
}

describe("extractSlideMedia", () => {
  test("extracts video/audio shapes, poster, timing, sndTgt and fallback rels", async () => {
    const bytes = syntheticDeck();
    const pres = await Presentation.open(bytes);
    const result = await extractSlideMedia(pres, 1);

    expect(result.cues.map((c) => c.id)).toEqual([
      "media-shape-2",
      "media-shape-3",
      "media-rel-rId7",
      "media-rel-rId6",
    ]);

    const video = result.cues[0];
    expect(video).toBeDefined();
    if (!video) return;
    expect(video.kind).toBe("video");
    expect(video.nodeId).toBe("2");
    expect(video.partName).toBe("ppt/media/clip.mp4");
    expect(video.contentType).toBe("video/mp4");
    expect(video.posterPart).toBe("ppt/media/poster.png");
    expect(video.relId).toBe("rId2");
    expect(video.shapeKind).toBe("picture");
    expect(video.startMs).toBe(600);
    expect(video.durationMs).toBe(4000);
    expect(video.loop).toBe(true);
    expect(video.volume).toBe(0.6);
    expect(video.raw?.["vol"]).toBe("60000");

    const audio = result.cues[1];
    expect(audio).toBeDefined();
    if (!audio) return;
    expect(audio.kind).toBe("audio");
    expect(audio.nodeId).toBe("3");
    expect(audio.partName).toBe("ppt/media/audio.mp3");
    expect(audio.contentType).toBe("audio/mpeg");
    expect(audio.posterPart).toBeUndefined();
    expect(audio.relId).toBe("rId3");
    expect(audio.shapeKind).toBe("shape");
    expect(audio.startMs).toBe(1100);
    expect(audio.durationMs).toBe(1500);
    expect(audio.trimStartMs).toBe(100);
    expect(audio.trimEndMs).toBe(1600);
    expect(audio.loop).toBeUndefined();
    expect(audio.volume).toBe(0.25);

    const snd = result.cues[2];
    expect(snd).toBeDefined();
    if (!snd) return;
    expect(snd.kind).toBe("audio");
    expect(snd.nodeId).toBeUndefined();
    expect(snd.partName).toBe("ppt/media/chime.wav");
    expect(snd.contentType).toBe("audio/wav");
    expect(snd.startMs).toBe(100);
    expect(snd.durationMs).toBeUndefined();
    expect(snd.relId).toBe("rId7");

    const fallback = result.cues[3];
    expect(fallback).toBeDefined();
    if (!fallback) return;
    expect(fallback.kind).toBe("video");
    expect(fallback.nodeId).toBeUndefined();
    expect(fallback.partName).toBe("ppt/media/extra.mp4");
    expect(fallback.contentType).toBe("video/mp4");
    expect(fallback.startMs).toBeUndefined();
    expect(fallback.durationMs).toBeUndefined();
    expect(fallback.relId).toBe("rId6");

    // p14:media duplicates the videoFile target and must not produce an extra cue.
    expect(result.cues.some((c) => c.relId === "rId1")).toBe(false);

    // Broken rel/part are warned and skipped without throwing.
    expect(
      result.warnings.some((w) => w.includes('relationship "rId99" not found')),
    ).toBe(true);
    expect(
      result.warnings.some((w) => w.includes('part "ppt/media/missing.mp4"')),
    ).toBe(true);
    expect(result.cues.some((c) => c.nodeId === "4" || c.nodeId === "5")).toBe(
      false,
    );
  });

  test("uses playFrom command fallback for click-started media", async () => {
    const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/video" Target="../media/clip.mp4"/>
<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/poster.png"/>
</Relationships>`;
    const timing = `<p:timing><p:tnLst><p:par>
      <p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>
        <p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>
          <p:par><p:cTn id="3" fill="hold">
            <p:stCondLst><p:cond delay="indefinite"/></p:stCondLst>
            <p:childTnLst>
              <p:par><p:cTn id="4" fill="hold">
                <p:stCondLst><p:cond delay="0"/></p:stCondLst>
                <p:childTnLst><p:par><p:cTn id="5" presetID="1" presetClass="mediacall" presetSubtype="0" fill="hold" nodeType="clickEffect">
                  <p:stCondLst><p:cond delay="0"/></p:stCondLst>
                  <p:childTnLst>
                    <p:cmd type="call" cmd="playFrom(0.0)"><p:cBhvr><p:cTn id="6" dur="3166" fill="hold"/>
                      <p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:cmd>
                    <p:cmd type="call" cmd="togglePause"><p:cBhvr><p:cTn id="7" dur="1" fill="hold"/>
                      <p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:cmd>
                  </p:childTnLst>
                </p:cTn></p:par></p:childTnLst>
              </p:cTn></p:par>
            </p:childTnLst>
          </p:cTn></p:par>
        </p:childTnLst></p:cTn></p:seq>
        <p:video><p:cMediaNode vol="80000">
          <p:cTn id="8" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst></p:cTn>
          <p:tgtEl><p:spTgt spid="2"/></p:tgtEl>
        </p:cMediaNode></p:video>
      </p:childTnLst></p:cTn>
    </p:par></p:tnLst></p:timing>`;
    const slide =
      SLIDE_HEADER +
      `<p:cSld><p:spTree>${SP_TREE_STUB}${VIDEO_PIC}</p:spTree></p:cSld>${timing}</p:sld>`;
    const bytes = syntheticDeck({
      "ppt/slides/slide1.xml": slide,
      "ppt/slides/_rels/slide1.xml.rels": rels,
    });
    const pres = await Presentation.open(bytes);
    const result = await extractSlideMedia(pres, 1);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]).toMatchObject({
      id: "media-shape-2",
      kind: "video",
      nodeId: "2",
      partName: "ppt/media/clip.mp4",
      startMs: 0,
      durationMs: 3166,
      volume: 0.8,
      posterPart: "ppt/media/poster.png",
    });
  });

  test("returns warnings for out-of-range slides and no cues for empty slides", async () => {
    const pres = await Presentation.open(syntheticDeck());
    const empty = await extractSlideMedia(pres, 2);
    expect(empty.cues).toEqual([]);
    expect(empty.warnings).toEqual([]);

    const invalid = await extractSlideMedia(pres, 99);
    expect(invalid.cues).toEqual([]);
    expect(invalid.warnings[0]).toContain("out of range");
  });

  test("attaches JSON-serializable media cues to SlideScene only when present", async () => {
    const pres = await Presentation.open(syntheticDeck());
    const scene1 = await buildSlideScene(pres, 1);
    const extracted = await extractSlideMedia(pres, 1);
    expect(scene1.media).toEqual(extracted.cues);
    expect(JSON.parse(JSON.stringify(scene1.media))).toEqual(scene1.media);

    const scene2 = await buildSlideScene(pres, 2);
    expect(scene2.media).toBeUndefined();
  });
});

describe("mediaAt scheduler", () => {
  const loopCue: SlideMediaCue = {
    id: "loop",
    kind: "video",
    partName: "ppt/media/loop.mp4",
    startMs: 500,
    durationMs: 4000,
    loop: true,
    volume: 0.6,
  };
  const audioCue: SlideMediaCue = {
    id: "audio",
    kind: "audio",
    partName: "ppt/media/audio.mp3",
    startMs: 1000,
    durationMs: 1500,
    volume: 0.25,
  };
  const untimedCue: SlideMediaCue = {
    id: "untimed",
    kind: "video",
    partName: "ppt/media/poster.mp4",
    posterPart: "ppt/media/poster.png",
  };
  const openEndedCue: SlideMediaCue = {
    id: "open",
    kind: "audio",
    partName: "ppt/media/open.wav",
    startMs: 200,
  };

  test("handles untimed, timed, looping and ended states", () => {
    const cues = [loopCue, audioCue, untimedCue, openEndedCue];

    const atNegative = mediaAt(cues, -50);
    expect(atNegative.map((a) => a.cue.id)).toEqual(["untimed"]);
    expect(atNegative[0]).toMatchObject({
      localTimeMs: 0,
      playing: false,
      ended: false,
      volume: 1,
    });

    const at0 = mediaAt(cues, 0);
    expect(at0.map((a) => a.cue.id)).toEqual(["untimed"]);

    const at200 = mediaAt(cues, 200);
    expect(at200.map((a) => a.cue.id)).toEqual(["untimed", "open"]);
    expect(at200[1]).toMatchObject({
      localTimeMs: 0,
      playing: true,
      ended: false,
      volume: 1,
    });

    const at600 = mediaAt(cues, 600);
    expect(at600.map((a) => a.cue.id)).toEqual(["loop", "untimed", "open"]);
    expect(at600[0]).toMatchObject({
      localTimeMs: 100,
      playing: true,
      ended: false,
      volume: 0.6,
    });

    const at2400 = mediaAt(cues, 2400);
    const audioMid = at2400.find((a) => a.cue.id === "audio");
    expect(audioMid).toMatchObject({
      localTimeMs: 1400,
      playing: true,
      ended: false,
      volume: 0.25,
    });

    const at2500 = mediaAt(cues, 2500);
    expect(at2500.find((a) => a.cue.id === "audio")).toMatchObject({
      localTimeMs: 1500,
      playing: false,
      ended: true,
    });

    const at6500 = mediaAt(cues, 6500);
    expect(at6500.find((a) => a.cue.id === "loop")).toMatchObject({
      localTimeMs: 2000,
      playing: true,
      ended: false,
    });
    expect(at6500.find((a) => a.cue.id === "audio")).toMatchObject({
      localTimeMs: 1500,
      playing: false,
      ended: true,
    });

    const atExactLoop = mediaAt(cues, 4500);
    expect(atExactLoop.find((a) => a.cue.id === "loop")).toMatchObject({
      localTimeMs: 0,
      playing: true,
      ended: false,
    });
  });

  test("supports loop override, trim-derived duration and clamping", () => {
    const alpha: SlideMediaCue = {
      id: "alpha",
      kind: "video",
      partName: "ppt/media/alpha.mp4",
      startMs: 0,
      durationMs: 500,
      loop: false,
    };
    const trimmed: SlideMediaCue = {
      id: "trimmed",
      kind: "video",
      partName: "ppt/media/trimmed.mp4",
      startMs: 0,
      trimStartMs: 200,
      trimEndMs: 700,
    };

    const looped = mediaAt([alpha], 750, { loop: true });
    expect(looped).toHaveLength(1);
    expect(looped[0]).toMatchObject({
      localTimeMs: 250,
      playing: true,
      ended: false,
    });

    const ended = mediaAt([alpha], 500);
    expect(ended[0]).toMatchObject({
      localTimeMs: 500,
      playing: false,
      ended: true,
    });

    const trimMid = mediaAt([trimmed], 250);
    expect(trimMid[0]).toMatchObject({
      localTimeMs: 250,
      playing: true,
      ended: false,
    });
    const trimEnd = mediaAt([trimmed], 9999);
    expect(trimEnd[0]).toMatchObject({
      localTimeMs: 500,
      playing: false,
      ended: true,
    });

    const nan = mediaAt([openEndedCue], Number.NaN);
    expect(nan).toEqual([]);
    expect(mediaAt([openEndedCue], 1e12)[0]?.localTimeMs).toBe(1e12 - 200);
  });
});

class FakeMediaElement {
  readonly kind: "video" | "audio";
  src = "";
  poster = "";
  preload = "";
  loop = false;
  paused = true;
  muted = false;
  volume = 1;
  currentTime = 0;
  playCalls = 0;
  pauseCalls = 0;
  removedAttributes: string[] = [];

  constructor(kind: "video" | "audio") {
    this.kind = kind;
  }

  play(): Promise<void> {
    this.playCalls++;
    this.paused = false;
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls++;
    this.paused = true;
  }

  removeAttribute(name: string): void {
    this.removedAttributes.push(name);
    if (name === "src") this.src = "";
  }
}

function asMediaElement(el: FakeMediaElement): HTMLMediaElement {
  return el as unknown as HTMLMediaElement;
}

describe("DomMediaStore", () => {
  test("prepares blob URLs/posters, syncs playback and disposes cleanly", async () => {
    const pkg = OpcPackage.open(syntheticDeck());
    const pres = await Presentation.open(pkg);
    const extracted = await extractSlideMedia(pres, 1);
    const cues = extracted.cues;
    const missingCue: SlideMediaCue = {
      id: "missing",
      kind: "video",
      partName: "ppt/media/nope.mp4",
    };

    const elements = new Map<string, FakeMediaElement>();
    const elementsByKind: FakeMediaElement[] = [];
    const createdBlobs: Blob[] = [];
    const urls: string[] = [];
    const revoked: string[] = [];

    const store = new DomMediaStore(pkg, {
      createElement: (kind) => {
        const el = new FakeMediaElement(kind);
        elementsByKind.push(el);
        return asMediaElement(el);
      },
      createObjectURL: (blob) => {
        createdBlobs.push(blob);
        const url = `blob:fake/${urls.length + 1}`;
        urls.push(url);
        return url;
      },
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
      driftThresholdMs: 250,
    });

    const prepared = await store.prepare([...cues, missingCue]);
    expect(prepared.prepared).toBe(4);
    expect(prepared.failed).toHaveLength(1);
    expect(prepared.failed[0]?.id).toBe("missing");
    expect(prepared.failed[0]?.error).toContain("ppt/media/nope.mp4");

    // 4 media blobs + 1 poster blob for the video cue.
    expect(urls).toHaveLength(5);
    expect(createdBlobs[0]?.type).toBe("video/mp4");
    expect(elementsByKind).toHaveLength(4);
    const [videoEl, audioEl, chimeEl, extraEl] = elementsByKind;
    expect(videoEl?.kind).toBe("video");
    expect(videoEl?.src).toBe("blob:fake/1");
    expect(videoEl?.poster).toBe("blob:fake/2");
    expect(videoEl?.loop).toBe(true);
    expect(videoEl?.volume).toBe(0.6);
    expect(audioEl?.kind).toBe("audio");
    expect(audioEl?.src).toBe("blob:fake/3");
    expect(audioEl?.poster).toBe("");
    expect(audioEl?.loop).toBe(false);
    expect(audioEl?.volume).toBe(0.25);
    expect(chimeEl?.src).toBe("blob:fake/4");
    expect(extraEl?.src).toBe("blob:fake/5");
    if (!videoEl || !audioEl || !chimeEl || !extraEl) return;

    // t=0: only untimed extra is active (poster-only); chime starts at 100ms.
    store.sync(cues, 0, { playing: true });
    expect(chimeEl.playCalls).toBe(0);
    expect(chimeEl.paused).toBe(true);
    expect(extraEl.playCalls).toBe(0);
    expect(extraEl.paused).toBe(true);
    expect(videoEl.paused).toBe(true);
    expect(audioEl.paused).toBe(true);

    // t=100ms: chime active from 0 local; plays (indefinite duration).
    store.sync(cues, 100, { playing: true });
    expect(chimeEl.playCalls).toBe(1);
    expect(chimeEl.paused).toBe(false);

    // t=700ms: video active at local 100ms; drift from 0 is below the
    // 250ms threshold, so it starts playing without an initial seek.
    store.sync(cues, 700, { playing: true });
    expect(videoEl.playCalls).toBe(1);
    expect(videoEl.paused).toBe(false);
    expect(videoEl.currentTime).toBeCloseTo(0, 5);
    expect(videoEl.volume).toBe(0.6);

    // t=1200ms: audio active local 100ms + trimStart 100ms => 0.2s (within
    // the 250ms drift threshold, so it starts from 0). Video desired is 0.6s
    // and drifts 0.6s from 0, so it seeks to 0.6.
    store.sync(cues, 1200, { playing: true });
    expect(audioEl.playCalls).toBe(1);
    expect(audioEl.paused).toBe(false);
    expect(audioEl.currentTime).toBeCloseTo(0, 5);
    expect(videoEl.currentTime).toBeCloseTo(0.6, 5);

    // Small drift (<= 250ms) does not seek (video desired 0.8s, stays 0.6);
    // audio desired 0.4s drifts > 250ms from 0, so it seeks to 0.4.
    store.sync(cues, 1400, { playing: true });
    expect(videoEl.currentTime).toBeCloseTo(0.6, 5);
    expect(audioEl.currentTime).toBeCloseTo(0.4, 5);
    // Large drift does seek (desired 1.4s).
    store.sync(cues, 2000, { playing: true });
    expect(videoEl.currentTime).toBeCloseTo(1.4, 5);

    // Paused timeline pauses active media, mutes, and still syncs seek time.
    store.sync(cues, 700, { playing: false, muted: true });
    expect(videoEl.paused).toBe(true);
    expect(videoEl.muted).toBe(true);
    expect(videoEl.currentTime).toBeCloseTo(0.1, 5);
    expect(audioEl.paused).toBe(true);
    expect(audioEl.muted).toBe(true);

    // Unmute and resume; audio reaches its trimmed end at 2600ms and pauses.
    store.sync(cues, 2600, { playing: true, muted: false });
    expect(audioEl.muted).toBe(false);
    expect(audioEl.paused).toBe(true);
    expect(audioEl.currentTime).toBeCloseTo(1.6, 5);
    // Video loops: 600 + 4000 = 4600 -> local 0.
    store.sync(cues, 4600, { playing: true });
    expect(videoEl.paused).toBe(false);
    expect(videoEl.currentTime).toBeCloseTo(0, 5);

    store.dispose();
    expect(revoked.sort()).toEqual(urls.slice().sort());
    expect(videoEl.paused).toBe(true);
    expect(videoEl.removedAttributes).toContain("src");
    expect(videoEl.src).toBe("");
    const revokedCount = revoked.length;
    store.dispose();
    expect(revoked.length).toBe(revokedCount);
    expect(store.sync(cues, 700, { playing: true }).length).toBeGreaterThan(0);
  });

  test("ignores play() rejection and reports element creation failures", async () => {
    const pkg = OpcPackage.open(syntheticDeck());
    const cue: SlideMediaCue = {
      id: "video-1",
      kind: "video",
      partName: "ppt/media/clip.mp4",
      contentType: "video/mp4",
      startMs: 0,
      durationMs: 1000,
    };
    const elements: FakeMediaElement[] = [];
    let rejectPlay = true;
    const store = new DomMediaStore(pkg, {
      createElement: (kind) => {
        if (kind === "audio") throw new Error("audio disabled");
        const el = new FakeMediaElement(kind);
        el.play = () => {
          el.playCalls++;
          el.paused = false;
          if (rejectPlay) return Promise.reject(new Error("NotAllowedError"));
          return Promise.resolve();
        };
        elements.push(el);
        return asMediaElement(el);
      },
      createObjectURL: () => "blob:blocked/1",
      revokeObjectURL: () => {},
    });

    const prepared = await store.prepare([
      cue,
      { id: "audio-fail", kind: "audio", partName: "ppt/media/audio.mp3" },
    ]);
    expect(prepared.prepared).toBe(1);
    expect(prepared.failed.map((f) => f.id)).toEqual(["audio-fail"]);

    const active = store.sync([cue], 100, { playing: true });
    await Bun.sleep(0);
    expect(active).toHaveLength(1);
    expect(elements[0]?.playCalls).toBe(1);
    rejectPlay = false;
    store.dispose();
  });
});
