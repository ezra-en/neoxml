import { describe, expect, test } from "bun:test";
import {
  OpcPackage,
  Presentation,
  buildSlideScene,
  parseXml,
  type SlideScene,
  type SlideTimeline,
  type XmlElement,
} from "../src/index.ts";
import { parseSlideTimeline } from "../src/animation/parse.ts";

const NS =
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';

function parseTiming(xml: string, slideIndex = 1): SlideTimeline {
  return parseSlideTimeline(parseXml(`<p:timing ${NS}>${xml}</p:timing>`), {
    slideIndex,
  });
}

function wrapMain(groups: string, extra = ""): string {
  return (
    "<p:tnLst><p:par>" +
    '<p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot">' +
    "<p:childTnLst>" +
    '<p:seq concurrent="1" nextAc="seek">' +
    '<p:cTn id="2" dur="indefinite" nodeType="mainSeq">' +
    `<p:childTnLst>${groups}</p:childTnLst>` +
    "</p:cTn></p:seq>" +
    "</p:childTnLst></p:cTn></p:par></p:tnLst>" +
    extra
  );
}

function clickGroup(inner: string, id = 3): string {
  return (
    `<p:par><p:cTn id="${id}" fill="hold">` +
    '<p:stCondLst><p:cond delay="indefinite"/></p:stCondLst>' +
    `<p:childTnLst>${inner}</p:childTnLst></p:cTn></p:par>`
  );
}

function autoGroup(inner: string, id = 3): string {
  return (
    `<p:par><p:cTn id="${id}" fill="hold">` +
    '<p:stCondLst><p:cond delay="0"/></p:stCondLst>' +
    `<p:childTnLst>${inner}</p:childTnLst></p:cTn></p:par>`
  );
}

/** One effect `p:par` (effect-level cTn wrapping one or more behaviors). */
function effect(attrs: string, body: string, delay = 0): string {
  return (
    `<p:par><p:cTn ${attrs}>` +
    `<p:stCondLst><p:cond delay="${delay}"/></p:stCondLst>` +
    `<p:childTnLst>${body}</p:childTnLst></p:cTn></p:par>`
  );
}

function animEffect(
  filter: string,
  transition: string,
  dur: number,
  spid: string,
): string {
  return (
    `<p:animEffect transition="${transition}" filter="${filter}">` +
    `<p:cBhvr><p:cTn id="e" dur="${dur}"/>` +
    `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl></p:cBhvr></p:animEffect>`
  );
}

function findTrack(tl: SlideTimeline, nodeId: string, kind: string) {
  const track = tl.tracks.find((t) => t.nodeId === nodeId && t.kind === kind);
  if (!track) {
    throw new Error(`Missing track kind=${kind} nodeId=${nodeId}`);
  }
  return track;
}

describe("timeline parser: sequence and schedule", () => {
  test("chains automatic and click groups sequentially", () => {
    const tl = parseTiming(
      wrapMain(
        autoGroup(
          effect(
            'id="10" presetClass="entr" presetID="1" presetSubtype="0"',
            animEffect("fade", "in", 400, "2"),
          ),
          3,
        ) +
          clickGroup(
            effect(
              'id="20" presetClass="entr" presetID="10" presetSubtype="0" nodeType="clickEffect"',
              animEffect("wipe(up)", "in", 300, "3"),
            ),
            4,
          ) +
          clickGroup(
            effect(
              'id="30" presetClass="entr" presetID="10" presetSubtype="0" nodeType="clickEffect"',
              animEffect("fade", "in", 500, "4"),
            ),
            5,
          ),
      ),
      7,
    );
    expect(tl.slideIndex).toBe(7);
    expect(tl.hasAnimations).toBe(true);
    expect(tl.durationMs).toBe(1200);
    expect(tl.tracks).toHaveLength(3);

    const [auto, click1, click2] = tl.tracks;
    expect(auto).toMatchObject({
      id: "t0",
      nodeId: "2",
      kind: "fade",
      trigger: "auto",
      stepIndex: -1,
      startMs: 0,
      durationMs: 400,
      effect: "fade",
      targetVisible: true,
      preset: { class: "entr", id: 1, subtype: 0 },
    });
    expect(click1).toMatchObject({
      nodeId: "3",
      kind: "wipe",
      trigger: "click",
      stepIndex: 0,
      startMs: 400,
      durationMs: 300,
      effect: "wipe(up)",
      direction: "up",
      targetVisible: true,
    });
    expect(click2).toMatchObject({
      nodeId: "4",
      kind: "fade",
      trigger: "click",
      stepIndex: 1,
      startMs: 700,
      durationMs: 500,
    });
    expect(tl.steps).toEqual([
      {
        index: -1,
        trigger: "auto",
        startMs: 0,
        durationMs: 400,
        trackIds: ["t0"],
      },
      {
        index: 0,
        trigger: "click",
        startMs: 400,
        durationMs: 300,
        trackIds: ["t1"],
      },
      {
        index: 1,
        trigger: "click",
        startMs: 700,
        durationMs: 500,
        trackIds: ["t2"],
      },
    ]);
    expect(tl.warnings).toEqual([]);
  });

  test("handles with/after previous and explicit delays", () => {
    const group = clickGroup(
      effect(
        'id="10" presetClass="entr" nodeType="clickEffect"',
        animEffect("fade", "in", 500, "2"),
      ) +
        effect(
          'id="11" presetClass="entr" nodeType="withEffect"',
          animEffect("fade", "in", 300, "3"),
        ) +
        effect(
          'id="12" presetClass="entr" nodeType="afterEffect"',
          animEffect("fade", "in", 400, "4"),
        ) +
        `<p:par><p:cTn id="13" fill="hold">` +
        '<p:stCondLst><p:cond delay="400"/></p:stCondLst><p:childTnLst>' +
        effect(
          'id="14" presetClass="entr" nodeType="afterEffect"',
          animEffect("fade", "in", 100, "5"),
        ) +
        "</p:childTnLst></p:cTn></p:par>",
    );
    const tl = parseTiming(
      wrapMain(
        group +
          clickGroup(
            effect(
              'id="20" presetClass="entr" nodeType="clickEffect"',
              animEffect("fade", "in", 200, "6"),
            ),
            4,
          ),
      ),
    );
    const [a, b, c, d, next] = tl.tracks;
    expect(a).toMatchObject({ nodeId: "2", trigger: "click", startMs: 0 });
    expect(b).toMatchObject({
      nodeId: "3",
      trigger: "withPrevious",
      startMs: 0,
      durationMs: 300,
    });
    expect(c).toMatchObject({
      nodeId: "4",
      trigger: "afterPrevious",
      startMs: 300,
      durationMs: 400,
    });
    expect(d).toMatchObject({
      nodeId: "5",
      trigger: "afterPrevious",
      startMs: 400,
      durationMs: 100,
    });
    expect(tl.steps[0]).toMatchObject({ index: 0, startMs: 0, durationMs: 700 });
    expect(next).toMatchObject({ nodeId: "6", startMs: 700, stepIndex: 1 });
    expect(tl.steps[1]).toMatchObject({ index: 1, startMs: 700, durationMs: 200 });
    expect(tl.durationMs).toBe(900);
  });

  test("folds behavior-level delay into startMs and keeps delayMs", () => {
    const body =
      animEffect("fade", "in", 200, "2") +
      '<p:anim calcmode="lin" valueType="num">' +
      '<p:cBhvr><p:cTn id="d1" dur="200">' +
      '<p:stCondLst><p:cond delay="150"/></p:stCondLst></p:cTn>' +
      '<p:tgtEl><p:spTgt spid="2"/></p:tgtEl>' +
      "<p:attrNameLst><p:attrName>ppt_x</p:attrName></p:attrNameLst>" +
      "</p:cBhvr>" +
      '<p:tavLst><p:tav tm="0"><p:val><p:fltVal val="0"/></p:val></p:tav>' +
      '<p:tav tm="100000"><p:val><p:fltVal val="1"/></p:val></p:tav></p:tavLst>' +
      "</p:anim>";
    const tl = parseTiming(
      wrapMain(
        clickGroup(
          effect('id="10" presetClass="entr" nodeType="clickEffect"', body),
        ),
      ),
    );
    expect(tl.tracks[0]).toMatchObject({
      kind: "fade",
      startMs: 0,
      durationMs: 200,
    });
    expect(tl.tracks[0]?.delayMs).toBeUndefined();
    expect(tl.tracks[1]).toMatchObject({
      kind: "attr",
      attrName: "ppt_x",
      startMs: 150,
      delayMs: 150,
      durationMs: 200,
      keyframes: [
        { timeMs: 0, value: 0 },
        { timeMs: 200, value: 1 },
      ],
    });
    expect(tl.steps[0]).toMatchObject({ startMs: 0, durationMs: 350 });
    expect(tl.durationMs).toBe(350);
  });

  test("applies repeat, autoReverse, repeatDur, accel/decel, fill and restart", () => {
    const groups =
      clickGroup(
        effect(
          'id="10" presetClass="entr" nodeType="clickEffect" accel="50000" decel="25000" fill="hold"',
          '<p:animEffect transition="in" filter="fade"><p:cBhvr>' +
            '<p:cTn id="r1" dur="200" repeatCount="3" autoRev="1" fill="freeze" restart="whenNotActive"/>' +
            '<p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:animEffect>',
        ),
        3,
      ) +
      clickGroup(
        effect(
          'id="20" presetClass="entr" nodeType="clickEffect"',
          '<p:animEffect transition="in" filter="fade"><p:cBhvr>' +
            '<p:cTn id="r2" dur="100" repeatCount="10" repeatDur="500"/>' +
            '<p:tgtEl><p:spTgt spid="3"/></p:tgtEl></p:cBhvr></p:animEffect>',
        ),
        4,
      ) +
      clickGroup(
        effect(
          'id="30" presetClass="entr" nodeType="clickEffect"',
          '<p:animEffect transition="out" filter="fade"><p:cBhvr>' +
            '<p:cTn id="r3" dur="250" repeatCount="9999000"/>' +
            '<p:tgtEl><p:spTgt spid="4"/></p:tgtEl></p:cBhvr></p:animEffect>',
        ),
        5,
      );
    const tl = parseTiming(wrapMain(groups));
    expect(tl.tracks[0]).toMatchObject({
      durationMs: 200,
      repeatCount: 3,
      autoReverse: true,
      accel: 0.5,
      decel: 0.25,
      fill: "freeze",
      restart: "whenNotActive",
    });
    expect(tl.tracks[1]).toMatchObject({
      durationMs: 100,
      repeatCount: 10,
      repeatDurMs: 500,
    });
    expect(tl.tracks[2]).toMatchObject({
      durationMs: 250,
      repeatCount: "indefinite",
    });
    // 200 * 2 (autoReverse) * 3 = 1200; repeatDur capped at 500; indefinite one pass.
    expect(tl.steps.map((s) => [s.index, s.startMs, s.durationMs])).toEqual([
      [0, 0, 1200],
      [1, 1200, 500],
      [2, 1700, 250],
    ]);
    expect(tl.durationMs).toBe(1950);
  });
});

describe("timeline parser: behaviors", () => {
  test("parses set, anim, animEffect, animScale, animRot, animClr and cmd", () => {
    const body =
      effect(
        'id="10" presetClass="entr" nodeType="clickEffect"',
        '<p:set><p:cBhvr><p:cTn id="s1" dur="1"/>' +
          '<p:tgtEl><p:spTgt spid="10"/></p:tgtEl>' +
          "<p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst>" +
          '</p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set>',
      ) +
      effect(
        'id="20" presetClass="entr" nodeType="clickEffect"',
        '<p:anim calcmode="lin" valueType="num"><p:cBhvr>' +
          '<p:cTn id="a1" dur="500"/>' +
          '<p:tgtEl><p:spTgt spid="11"/></p:tgtEl>' +
          "<p:attrNameLst><p:attrName>ppt_w</p:attrName></p:attrNameLst>" +
          "</p:cBhvr><p:tavLst>" +
          '<p:tav tm="0"><p:val><p:fltVal val="0"/></p:val></p:tav>' +
          '<p:tav tm="50000"><p:val><p:strVal val="#ppt_w"/></p:val></p:tav>' +
          '<p:tav tm="100000"><p:val><p:fltVal val="1"/></p:val></p:tav>' +
          "</p:tavLst></p:anim>",
      ) +
      effect(
        'id="30" presetClass="entr" nodeType="clickEffect"',
        animEffect("slide(fromLeft)", "in", 300, "12") +
          animEffect("wipe(up)", "in", 300, "12") +
          animEffect("fade", "out", 300, "12") +
          animEffect("wheel(1)", "in", 300, "12"),
      ) +
      effect(
        'id="40" presetClass="emph" nodeType="clickEffect"',
        '<p:animScale><p:cBhvr><p:cTn id="sc1" dur="400"/>' +
          '<p:tgtEl><p:spTgt spid="13"/></p:tgtEl></p:cBhvr>' +
          '<p:from x="100000" y="100000"/>' +
          '<p:to x="200000" y="50000"/>' +
          '<p:by x="150000" y="120000"/></p:animScale>',
      ) +
      effect(
        'id="50" presetClass="emph" nodeType="clickEffect"',
        '<p:animRot by="120000" to="90000"><p:cBhvr><p:cTn id="ro1" dur="100"/>' +
          '<p:tgtEl><p:spTgt spid="14"/></p:tgtEl>' +
          "<p:attrNameLst><p:attrName>r</p:attrName></p:attrNameLst>" +
          "</p:cBhvr></p:animRot>",
      ) +
      effect(
        'id="60" presetClass="emph" nodeType="clickEffect"',
        '<p:animClr clrSpc="rgb" dir="cw"><p:cBhvr><p:cTn id="c1" dur="300"/>' +
          '<p:tgtEl><p:spTgt spid="15"/></p:tgtEl>' +
          "<p:attrNameLst><p:attrName>fillcolor</p:attrName></p:attrNameLst>" +
          "</p:cBhvr>" +
          '<p:from><a:srgbClr val="FFFFFF"/></p:from>' +
          '<p:to><a:srgbClr val="FF0000"/></p:to></p:animClr>',
      ) +
      effect(
        'id="70" presetClass="verb" nodeType="clickEffect"',
        '<p:cmd type="verb" cmd="ppaction://hlinkshowjump?jump=nextslide">' +
          '<p:cBhvr><p:cTn id="cm1" dur="1"/>' +
          '<p:tgtEl><p:spTgt spid="16"/></p:tgtEl></p:cBhvr></p:cmd>',
      );
    const tl = parseTiming(wrapMain(clickGroup(body)));
    expect(tl.warnings).toEqual([]);

    const setTrack = findTrack(tl, "10", "set");
    expect(setTrack).toMatchObject({
      attrName: "style.visibility",
      to: "visible",
      targetVisible: true,
      durationMs: 1,
    });

    const animTrack = findTrack(tl, "11", "attr");
    expect(animTrack.attrName).toBe("ppt_w");
    expect(animTrack.keyframes).toEqual([
      { timeMs: 0, value: 0 },
      { timeMs: 250, value: "#ppt_w", formula: "#ppt_w" },
      { timeMs: 500, value: 1 },
    ]);

    const effects = tl.tracks.filter(
      (t) => t.nodeId === "12" && t.kind !== "unknown",
    );
    expect(effects).toHaveLength(4);
    expect(effects[0]).toMatchObject({
      kind: "slide",
      effect: "slide(fromLeft)",
      direction: "fromLeft",
      targetVisible: true,
    });
    expect(effects[1]).toMatchObject({
      kind: "wipe",
      effect: "wipe(up)",
      direction: "up",
      targetVisible: true,
    });
    expect(effects[2]).toMatchObject({
      kind: "fade",
      effect: "fade",
      targetVisible: false,
    });
    expect(effects[3]).toMatchObject({
      kind: "wipe",
      effect: "wheel(1)",
      direction: "1",
      targetVisible: true,
    });

    const scale = findTrack(tl, "13", "scale");
    expect(scale.from).toEqual({ x: 1, y: 1 });
    expect(scale.to).toEqual({ x: 2, y: 0.5 });
    expect(scale.by).toEqual({ x: 1.5, y: 1.2 });

    const rotate = findTrack(tl, "14", "rotate");
    expect(rotate).toMatchObject({ attrName: "r", by: 2, to: 1.5 });

    const color = findTrack(tl, "15", "color");
    expect(color).toMatchObject({
      attrName: "fillcolor",
      direction: "cw",
      from: [255, 255, 255, 1],
      to: [255, 0, 0, 1],
    });

    const command = findTrack(tl, "16", "command");
    expect(command.command).toBe("ppaction://hlinkshowjump?jump=nextslide");
    expect(command.raw).toMatchObject({ type: "verb" });
  });

  test("warns on unsupported animEffect filters without failing", () => {
    const tl = parseTiming(
      wrapMain(
        clickGroup(
          effect(
            'id="10" presetClass="entr" nodeType="clickEffect"',
            animEffect("mysteryZoom(3)", "in", 300, "2"),
          ),
        ),
      ),
    );
    expect(tl.hasAnimations).toBe(true);
    expect(tl.tracks[0]).toMatchObject({
      kind: "unknown",
      effect: "mysteryZoom(3)",
      direction: "3",
      targetVisible: true,
    });
    expect(
      tl.warnings.some((w) =>
        w.includes('unsupported animEffect filter "mysteryZoom(3)"'),
      ),
    ).toBe(true);
  });

  test("samples animMotion paths (M/L/C/Z, E marker, fixed mode, unsupported)", () => {
    const motion = (attrs: string, spid: string, dur = 1000) =>
      effect(
        `id="m-${spid}" presetClass="path" presetID="0" nodeType="clickEffect"`,
        `<p:animMotion ${attrs}><p:cBhvr><p:cTn id="p-${spid}" dur="${dur}"/>` +
          `<p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl>` +
          "<p:attrNameLst><p:attrName>ppt_x</p:attrName><p:attrName>ppt_y</p:attrName></p:attrNameLst>" +
          "</p:cBhvr></p:animMotion>",
      );

    const line = parseTiming(
      wrapMain(
        clickGroup(
          motion(
            'origin="layout" pathEditMode="relative" path="M 0 0 L 0 0.5 E"',
            "20",
          ),
        ),
      ),
    );
    expect(line.warnings).toEqual([]);
    const lineTrack = findTrack(line, "20", "motion");
    expect(lineTrack.attrName).toBe("ppt_x,ppt_y");
    expect(lineTrack.motionPath).toEqual([
      { timeMs: 0, dx: 0, dy: 0 },
      { timeMs: 1000, dx: 0, dy: 0.5 },
    ]);
    expect(lineTrack.raw).toMatchObject({
      origin: "layout",
      pathEditMode: "relative",
    });

    const curve = parseTiming(
      wrapMain(
        clickGroup(
          motion(
            'origin="layout" pathEditMode="relative" path="M 0 0 L 0.5 0 C 0.5 0.25 0.75 0.5 1 0.5 Z"',
            "21",
          ),
        ),
      ),
    );
    const points = findTrack(curve, "21", "motion").motionPath ?? [];
    expect(points.length).toBe(19);
    expect(points[0]).toEqual({ timeMs: 0, dx: 0, dy: 0 });
    expect(points[points.length - 1]).toEqual({ timeMs: 1000, dx: 0, dy: 0 });
    for (let i = 1; i < points.length; i++) {
      expect(points[i]!.timeMs).toBeGreaterThanOrEqual(points[i - 1]!.timeMs);
    }
    const lineEnd = points.find(
      (p) => Math.abs(p.dx - 0.5) < 1e-9 && Math.abs(p.dy) < 1e-9,
    );
    expect(lineEnd).toBeDefined();
    expect(lineEnd!.timeMs).toBeGreaterThan(0);
    expect(lineEnd!.timeMs).toBeLessThan(1000);
    expect(Math.max(...points.map((p) => p.dx))).toBeCloseTo(1, 6);
    expect(Math.max(...points.map((p) => p.dy))).toBeCloseTo(0.5, 6);

    const fixed = parseTiming(
      wrapMain(
        clickGroup(
          motion('pathEditMode="fixed" path="M 0 0 L 0.25 0.75"', "22", 500),
        ),
      ),
    );
    const fixedTrack = findTrack(fixed, "22", "motion");
    expect(fixedTrack.motionPath).toEqual([
      { timeMs: 0, dx: 0, dy: 0 },
      { timeMs: 500, dx: 0.25, dy: 0.75 },
    ]);
    expect(
      fixed.warnings.some((w) =>
        w.includes('pathEditMode "fixed" treated as relative offsets'),
      ),
    ).toBe(true);

    const unsupported = parseTiming(
      wrapMain(
        clickGroup(motion('path="M 0 0 Q 1 1 0 1"', "23", 500)),
      ),
    );
    expect(unsupported.tracks).toHaveLength(0);
    expect(unsupported.hasAnimations).toBe(false);
    expect(
      unsupported.warnings.some((w) =>
        w.includes('unsupported animMotion path command "Q"'),
      ),
    ).toBe(true);
  });

  test("captures click targets and interactive sequence triggers", () => {
    const mainGroups =
      clickGroup(
        effect(
          'id="10" presetClass="entr" nodeType="clickEffect"',
          animEffect("fade", "in", 300, "2"),
        ),
        3,
      ) +
      `<p:par><p:cTn id="4" fill="hold"><p:stCondLst>` +
      '<p:cond evt="onClick" delay="0"><p:tgtEl><p:spTgt spid="9"/></p:tgtEl></p:cond>' +
      "</p:stCondLst><p:childTnLst>" +
      effect(
        'id="20" presetClass="entr" nodeType="clickEffect"',
        animEffect("fade", "in", 200, "3"),
      ) +
      "</p:childTnLst></p:cTn></p:par>";
    const interactive =
      '<p:seq><p:cTn id="30" restart="whenNotActive" fill="hold" nodeType="interactiveSeq">' +
      '<p:stCondLst><p:cond evt="onClick" delay="0"><p:tgtEl><p:spTgt spid="7"/></p:tgtEl></p:cond></p:stCondLst>' +
      '<p:childTnLst><p:par><p:cTn id="31" fill="hold">' +
      '<p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>' +
      effect(
        'id="32" presetClass="verb" presetID="1" nodeType="clickEffect"',
        '<p:cmd type="verb" cmd="ppaction://hlinkshowjump?jump=nextslide">' +
          '<p:cBhvr><p:cTn id="33" dur="1" fill="hold"/>' +
          '<p:tgtEl><p:spTgt spid="7"/></p:tgtEl></p:cBhvr></p:cmd>',
      ) +
      "</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn>" +
      '<p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst>' +
      '<p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst>' +
      "</p:seq>";
    const xml =
      "<p:tnLst><p:par>" +
      '<p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot">' +
      "<p:childTnLst>" +
      '<p:seq concurrent="1" nextAc="seek">' +
      '<p:cTn id="2" dur="indefinite" nodeType="mainSeq">' +
      `<p:childTnLst>${mainGroups}</p:childTnLst>` +
      "</p:cTn></p:seq>" +
      interactive +
      "</p:childTnLst></p:cTn></p:par></p:tnLst>";
    const tl = parseTiming(xml);
    expect(tl.steps).toHaveLength(3);
    expect(tl.steps[0]).toMatchObject({
      index: 0,
      trigger: "click",
      startMs: 0,
      durationMs: 300,
    });
    expect(tl.steps[0]?.triggerNodeId).toBeUndefined();
    expect(tl.steps[1]).toMatchObject({
      index: 1,
      trigger: "click",
      triggerNodeId: "9",
      startMs: 300,
      durationMs: 200,
    });
    expect(tl.steps[2]).toMatchObject({
      index: 2,
      trigger: "interactive",
      triggerNodeId: "7",
      startMs: 500,
      durationMs: 1,
    });
    const cmd = findTrack(tl, "7", "command");
    expect(cmd).toMatchObject({
      trigger: "interactive",
      stepIndex: 2,
      startMs: 500,
      command: "ppaction://hlinkshowjump?jump=nextslide",
    });
    expect(tl.durationMs).toBe(501);
  });

  test("maps bldLst and spTgt paragraph ranges to textBuild metadata", () => {
    const spids = [
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "10",
      "11",
      "12",
    ];
    const effectsXml = spids
      .map((spid, idx) => {
        const grp =
          spid === "10" || spid === "9"
            ? ""
            : ` grpId="${spid === "4" ? "1" : "0"}"`;
        const target =
          spid === "10"
            ? '<p:spTgt spid="10"><p:txEl><p:pRg st="4" end="5"/></p:txEl></p:spTgt>'
            : spid === "11"
              ? '<p:spTgt spid="11"><p:txEl><p:pRg st="2" end="2"/></p:txEl></p:spTgt>'
              : `<p:spTgt spid="${spid}"/>`;
        return effect(
          `id="e${idx}" presetClass="entr" presetID="10" nodeType="clickEffect"${grp}`,
          '<p:animEffect transition="in" filter="fade"><p:cBhvr>' +
            '<p:cTn id="ct" dur="50"/>' +
            `<p:tgtEl>${target}</p:tgtEl>` +
            "</p:cBhvr></p:animEffect>",
        );
      })
      .join("");
    const bldLst =
      "<p:bldLst>" +
      '<p:bldP spid="2" grpId="0" build="p"/>' +
      '<p:bldP spid="3" grpId="0" animBg="1"/>' +
      '<p:bldP spid="4" grpId="0" build="p"/>' +
      '<p:bldP spid="4" grpId="1"/>' +
      '<p:bldGraphic spid="5" grpId="0"/>' +
      '<p:bldDgm spid="6" grpId="0"/>' +
      '<p:bldChart spid="7" grpId="0"/>' +
      '<p:bldOleChart spid="8" grpId="0"/>' +
      '<p:bldP spid="9" grpId="0" build="p"><p:txEl><p:pRg st="1" end="3"/></p:txEl></p:bldP>' +
      '<p:bldP spid="11" grpId="0" build="p"/>' +
      '<p:bldP spid="12" grpId="0" build="p"><p:bldAsOne/></p:bldP>' +
      "</p:bldLst>";
    const tl = parseTiming(wrapMain(clickGroup(effectsXml, 3), bldLst));
    expect(tl.tracks).toHaveLength(spids.length);
    expect(findTrack(tl, "2", "fade").textBuild).toEqual({
      kind: "p",
      groupId: "0",
    });
    expect(findTrack(tl, "3", "fade").textBuild).toEqual({
      kind: "all",
      groupId: "0",
    });
    expect(findTrack(tl, "4", "fade").textBuild).toEqual({
      kind: "all",
      groupId: "1",
    });
    expect(findTrack(tl, "5", "fade").textBuild?.kind).toBe("graphic");
    expect(findTrack(tl, "6", "fade").textBuild?.kind).toBe("diagram");
    expect(findTrack(tl, "7", "fade").textBuild?.kind).toBe("chart");
    expect(findTrack(tl, "8", "fade").textBuild?.kind).toBe("chart");
    expect(findTrack(tl, "9", "fade").textBuild).toEqual({
      kind: "p",
      groupId: "0",
      paragraphStart: 1,
      paragraphEnd: 3,
    });
    expect(findTrack(tl, "10", "fade").textBuild).toEqual({
      kind: "p",
      paragraphStart: 4,
      paragraphEnd: 5,
    });
    expect(findTrack(tl, "11", "fade").textBuild).toEqual({
      kind: "p",
      groupId: "0",
      paragraphStart: 2,
      paragraphEnd: 2,
    });
    expect(findTrack(tl, "12", "fade").textBuild).toEqual({
      kind: "all",
      groupId: "0",
    });
    expect(findTrack(tl, "4", "fade").groupId).toBe("1");
  });
});

describe("timeline parser: robustness", () => {
  test("returns empty timelines for missing or empty timing", () => {
    const slide = parseXml(`<p:sld ${NS}><p:cSld/></p:sld>`);
    const fromSlide = parseSlideTimeline(slide, { slideIndex: 3 });
    expect(fromSlide).toEqual({
      slideIndex: 3,
      hasAnimations: false,
      durationMs: 0,
      tracks: [],
      steps: [],
      warnings: [],
    });
    expect(parseSlideTimeline(slide)).toMatchObject({
      slideIndex: 1,
      hasAnimations: false,
      durationMs: 0,
      tracks: [],
      steps: [],
      warnings: [],
    });
    const empty = parseTiming("");
    expect(empty.hasAnimations).toBe(false);
    expect(empty.tracks).toEqual([]);
    expect(empty.steps).toEqual([]);
    expect(empty.durationMs).toBe(0);
    expect(empty.warnings).toEqual([]);

    const bogus = parseTiming("<p:bogus/>");
    expect(bogus.hasAnimations).toBe(false);
    expect(bogus.warnings).toHaveLength(1);
    expect(bogus.warnings[0]).toContain("has no tnLst");
  });

  test("warns on unsupported behaviors and clamps absurd values", () => {
    const unknown = parseTiming(
      wrapMain(
        clickGroup(
          effect(
            'id="10" presetClass="entr" nodeType="clickEffect"',
            '<p:mystery><p:cBhvr><p:cTn id="x" dur="50"/>' +
              '<p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:mystery>',
          ),
        ),
      ),
    );
    expect(unknown.hasAnimations).toBe(false);
    expect(unknown.tracks).toEqual([]);
    expect(unknown.warnings).toContain(
      "timeline: unsupported behavior p:mystery",
    );

    const absurd = parseTiming(
      wrapMain(
        clickGroup(
          effect(
            'id="10" presetClass="entr" nodeType="clickEffect"',
            '<p:animEffect transition="in" filter="fade"><p:cBhvr>' +
              '<p:cTn id="big" dur="1e300">' +
              '<p:stCondLst><p:cond delay="999999999999"/></p:stCondLst>' +
              "</p:cTn>" +
              '<p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:animEffect>',
          ),
        ),
      ),
    );
    const track = absurd.tracks[0];
    expect(track).toBeDefined();
    expect(Number.isFinite(track!.startMs)).toBe(true);
    expect(Number.isFinite(track!.durationMs)).toBe(true);
    expect(track!.startMs).toBeGreaterThanOrEqual(0);
    expect(track!.startMs).toBeLessThanOrEqual(3_600_000);
    expect(track!.durationMs).toBeLessThanOrEqual(3_600_000);
    expect(absurd.durationMs).toBeLessThanOrEqual(3_600_000);
    expect(absurd.warnings.some((w) => w.includes("clamped"))).toBe(true);
  });

  test("handles invalid numbers and malformed motion paths", () => {
    const invalid = parseTiming(
      wrapMain(
        clickGroup(
          effect(
            'id="10" presetClass="entr" nodeType="clickEffect"',
            '<p:animEffect transition="in" filter="fade"><p:cBhvr>' +
              '<p:cTn id="bad" dur="notanumber" repeatCount="nope"/>' +
              '<p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:animEffect>' +
              '<p:animMotion path="M 0 0 L"><p:cBhvr>' +
              '<p:cTn id="bad2" dur="100"/>' +
              '<p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:animMotion>',
          ),
        ),
      ),
    );
    expect(invalid.tracks).toHaveLength(1);
    expect(invalid.tracks[0]).toMatchObject({ kind: "fade", durationMs: 0 });
    expect(
      invalid.warnings.some((w) => w.includes('invalid dur "notanumber"')),
    ).toBe(true);
    expect(
      invalid.warnings.some((w) => w.includes('invalid repeatCount "nope"')),
    ).toBe(true);
    expect(
      invalid.warnings.some((w) => w.includes("missing coordinates")),
    ).toBe(true);
  });

  test("caps deep trees, cyclic XML references and warning floods", () => {
    let nested = "";
    for (let i = 0; i < 100; i++) {
      nested += `<p:par><p:cTn id="${i + 10}"><p:childTnLst>`;
    }
    nested += animEffect("fade", "in", 100, "2");
    for (let i = 0; i < 100; i++) {
      nested += "</p:childTnLst></p:cTn></p:par>";
    }
    const deep = parseTiming(wrapMain(clickGroup(nested)));
    expect(deep.warnings.some((w) => w.includes("truncated"))).toBe(true);

    // Many distinct unsupported elements: warnings are deduped and capped.
    let flood = "";
    for (let i = 0; i < 80; i++) {
      flood +=
        `<p:bad${i}><p:cBhvr><p:cTn dur="1"/>` +
        '<p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:bad' +
        `${i}>`;
    }
    const flooded = parseTiming(
      wrapMain(clickGroup(effect('id="10" nodeType="clickEffect"', flood))),
    );
    expect(flooded.warnings.length).toBeLessThanOrEqual(64);
    expect(flooded.warnings[flooded.warnings.length - 1]).toContain(
      "additional warnings suppressed",
    );
    expect(new Set(flooded.warnings).size).toBe(flooded.warnings.length);

    // Simulated cyclic object graph (parsed XML mutated to point back).
    const cycEl = parseXml(
      `<p:timing ${NS}><p:tnLst><p:par><p:cTn id="1" nodeType="tmRoot">` +
        "<p:childTnLst></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>",
    );
    const tnLst = cycEl.children.find(
      (c): c is XmlElement => c.kind === "element" && c.local === "tnLst",
    );
    const rootPar = tnLst?.children.find(
      (c): c is XmlElement => c.kind === "element" && c.local === "par",
    );
    const ctn = rootPar?.children.find(
      (c): c is XmlElement => c.kind === "element" && c.local === "cTn",
    );
    const childList = ctn?.children.find(
      (c): c is XmlElement => c.kind === "element" && c.local === "childTnLst",
    );
    expect(childList).toBeDefined();
    expect(rootPar).toBeDefined();
    if (childList && rootPar) childList.children.push(rootPar);
    const cycResult = parseSlideTimeline(cycEl);
    expect(cycResult.hasAnimations).toBe(false);
    expect(cycResult.warnings.some((w) => w.includes("truncated"))).toBe(true);
  });
});

describe("timeline integration with SceneBuilder", () => {
  const SLIDE_HEADER =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">';
  const SP_TREE_STUB =
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
    '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

  async function openSyntheticSlide(slideXml: string): Promise<Presentation> {
    const bytes = new Uint8Array(
      await Bun.file(
        new URL("./fixtures/transitions.pptx", import.meta.url),
      ).arrayBuffer(),
    );
    const pkg = OpcPackage.open(bytes);
    pkg.setPart("ppt/slides/slide1.xml", slideXml);
    return Presentation.open(pkg);
  }

  test("populates scene.timeline while preserving timing summary and actions", async () => {
    const shape =
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Animated"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm>' +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp>';
    const timing =
      "<p:timing>" +
      wrapMain(
        clickGroup(
          effect(
            'id="10" presetClass="entr" presetID="10" presetSubtype="0" nodeType="clickEffect"',
            '<p:animEffect transition="in" filter="fade"><p:cBhvr>' +
              '<p:cTn id="11" dur="500"/>' +
              '<p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:animEffect>',
          ),
        ) +
          '<p:seq><p:cTn id="20" nodeType="interactiveSeq">' +
          '<p:stCondLst><p:cond evt="onClick" delay="0"><p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cond></p:stCondLst>' +
          '<p:childTnLst><p:par><p:cTn id="21" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst>' +
          '<p:childTnLst><p:par><p:cTn id="22" presetClass="verb" nodeType="clickEffect">' +
          '<p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>' +
          '<p:cmd type="verb" cmd="ppaction://hlinkshowjump?jump=nextslide">' +
          '<p:cBhvr><p:cTn id="23" dur="1" fill="hold"/>' +
          '<p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:cmd>' +
          "</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par></p:childTnLst>" +
          "</p:cTn></p:seq>",
      ) +
      "</p:timing>";
    const slideXml =
      SLIDE_HEADER +
      `<p:cSld><p:spTree>${SP_TREE_STUB}${shape}</p:spTree></p:cSld>` +
      `<p:transition><p:fade/></p:transition>${timing}</p:sld>`;
    const pres = await openSyntheticSlide(slideXml);
    const scene: SlideScene = await buildSlideScene(pres, 1);
    expect(scene.timeline).toBeDefined();
    const tl = scene.timeline;
    if (!tl) return;
    expect(tl.slideIndex).toBe(1);
    expect(tl.hasAnimations).toBe(true);
    expect(tl.tracks).toHaveLength(2);
    expect(tl.tracks[0]).toMatchObject({
      nodeId: "2",
      kind: "fade",
      trigger: "click",
      stepIndex: 0,
      startMs: 0,
      durationMs: 500,
      effect: "fade",
      targetVisible: true,
    });
    expect(tl.tracks[1]).toMatchObject({
      nodeId: "2",
      kind: "command",
      trigger: "interactive",
      stepIndex: 1,
      startMs: 500,
      durationMs: 1,
    });
    expect(tl.steps).toHaveLength(2);
    expect(tl.steps[1]).toMatchObject({
      index: 1,
      trigger: "interactive",
      triggerNodeId: "2",
      startMs: 500,
    });
    expect(tl.durationMs).toBe(501);

    // Existing compact summary, actions, transition and warning behavior stay intact.
    expect(scene.transition).toEqual({ type: "fade" });
    expect(scene.timing?.effectCount).toBe(2);
    expect(scene.timing?.steps).toHaveLength(2);
    expect(scene.actions).toEqual([
      {
        action: "ppaction://hlinkshowjump?jump=nextslide",
        targetNodeId: "2",
        commandType: "verb",
        event: "onClick",
        jump: "nextslide",
        slideIndex: 2,
      },
    ]);
    expect(scene.warnings).toHaveLength(1);
    expect(scene.warnings[0]).toContain("timing/animation present (not rendered)");
  });

  test("leaves scene.timeline undefined when the slide has no timing", async () => {
    const slideXml =
      SLIDE_HEADER +
      `<p:cSld><p:spTree>${SP_TREE_STUB}</p:spTree></p:cSld></p:sld>`;
    const pres = await openSyntheticSlide(slideXml);
    const scene = await buildSlideScene(pres, 1);
    expect(scene.timeline).toBeUndefined();
    expect(scene.timing).toBeUndefined();
  });

  test("builds slides with deep/malformed timing without throwing", async () => {
    let nested = "";
    for (let i = 0; i < 80; i++) {
      nested += `<p:par><p:cTn id="${i + 10}"><p:childTnLst>`;
    }
    nested += animEffect("fade", "in", 100, "2");
    for (let i = 0; i < 80; i++) {
      nested += "</p:childTnLst></p:cTn></p:par>";
    }
    const timing = `<p:timing>${wrapMain(clickGroup(nested))}</p:timing>`;
    const slideXml =
      SLIDE_HEADER +
      `<p:cSld><p:spTree>${SP_TREE_STUB}</p:spTree></p:cSld>${timing}</p:sld>`;
    const pres = await openSyntheticSlide(slideXml);
    const scene = await buildSlideScene(pres, 1);
    expect(scene.timeline).toBeDefined();
    expect(
      scene.timeline?.warnings.some((w) => w.includes("truncated")),
    ).toBe(true);
  });
});
