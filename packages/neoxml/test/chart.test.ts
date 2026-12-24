import { describe, expect, test } from "bun:test";
import { Presentation } from "../src/index.ts";
import { crc32, writeZip, type ZipWriteEntry } from "../src/opc/writer.ts";
import { SceneBuilder } from "../src/scene/build.ts";
import { parseChartXml } from "../src/scene/chart.ts";
import type { SceneChartNode } from "../src/scene/types.ts";
import { parseXml } from "../src/xml/parse.ts";

const NS = [
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"',
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
  'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"',
].join(" ");

function slideXml(chartRid = "rId2", xfrmAttrs = ""): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${NS}>
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:graphicFrame>
        <p:nvGraphicFramePr>
          <p:cNvPr id="10" name="Chart 1"/>
          <p:cNvGraphicFramePr/>
          <p:nvPr/>
        </p:nvGraphicFramePr>
        <p:xfrm ${xfrmAttrs}>
          <a:off x="1524000" y="952500"/>
          <a:ext cx="6096000" cy="3429000"/>
        </p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">
            <c:chart r:id="${chartRid}"/>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
    </p:spTree>
  </p:cSld>
</p:sld>`;
}

const SLIDE_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>
</Relationships>`;

const THEME_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Test">
  <a:themeElements>
    <a:clrScheme name="Test">
      <a:dk1><a:srgbClr val="000000"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="44546A"/></a:dk2>
      <a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
      <a:accent1><a:srgbClr val="4472C4"/></a:accent1>
      <a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
      <a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>
      <a:accent4><a:srgbClr val="FFC000"/></a:accent4>
      <a:accent5><a:srgbClr val="5B9BD5"/></a:accent5>
      <a:accent6><a:srgbClr val="70AD47"/></a:accent6>
      <a:hlink><a:srgbClr val="0563C1"/></a:hlink>
      <a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Test">
      <a:majorFont><a:latin typeface="Arial"/></a:majorFont>
      <a:minorFont><a:latin typeface="Arial"/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Test">
      <a:fillStyleLst/>
      <a:lnStyleLst/>
      <a:effectStyleLst/>
      <a:bgFillStyleLst/>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`;

function chartSpace(inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace ${NS}>
  <c:chart>
${inner}
  </c:chart>
</c:chartSpace>`;
}

function baseFiles(chartContent: string): Record<string, string> {
  return {
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
    "ppt/presentation.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation ${NS}>
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
    "ppt/slides/slide1.xml": slideXml(),
    "ppt/slides/_rels/slide1.xml.rels": SLIDE_RELS,
    "ppt/slideLayouts/slideLayout1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout ${NS}><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`,
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`,
    "ppt/slideMasters/slideMaster1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster ${NS}>
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
</p:sldMaster>`,
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`,
    "ppt/theme/theme1.xml": THEME_XML,
    "ppt/charts/chart1.xml": chartContent,
  };
}

function zipFiles(files: Record<string, string>): Uint8Array {
  const encoder = new TextEncoder();
  const entries: ZipWriteEntry[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = encoder.encode(content);
    entries.push({
      name,
      method: 0,
      crc32: crc32(data),
      uncompressedSize: data.byteLength,
      compressedData: data,
    });
  }
  return writeZip(entries);
}

async function buildScene(
  chartContent: string,
  mutate?: (files: Record<string, string>) => void,
) {
  const files = baseFiles(chartContent);
  if (mutate) mutate(files);
  const pres = await Presentation.open(zipFiles(files));
  return new SceneBuilder(pres).buildSlide(1);
}

function chartNode(scene: Awaited<ReturnType<typeof buildScene>>): SceneChartNode {
  const nodes = scene.nodes.filter(
    (node): node is SceneChartNode => node.kind === "chart",
  );
  expect(nodes.length).toBe(1);
  return nodes[0]!;
}

function columnChartXml(): string {
  return chartSpace(`    <c:title>
      <c:tx>
        <c:rich>
          <a:bodyPr/>
          <a:lstStyle/>
          <a:p><a:r><a:t>Quarterly Sales</a:t></a:r></a:p>
        </c:rich>
      </c:tx>
    </c:title>
    <c:plotArea>
      <c:barChart>
        <c:barDir val="col"/>
        <c:grouping val="clustered"/>
        <c:varyColors val="0"/>
        <c:ser>
          <c:idx val="0"/>
          <c:order val="0"/>
          <c:tx>
            <c:strRef>
              <c:f>Sheet1!$B$1</c:f>
              <c:strCache>
                <c:ptCount val="1"/>
                <c:pt idx="0"><c:v>North</c:v></c:pt>
              </c:strCache>
            </c:strRef>
          </c:tx>
          <c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>
          <c:cat>
            <c:strRef>
              <c:f>Sheet1!$A$2:$A$4</c:f>
              <c:strCache>
                <c:ptCount val="3"/>
                <c:pt idx="0"><c:v>Q1</c:v></c:pt>
                <c:pt idx="1"><c:v>Q2</c:v></c:pt>
                <c:pt idx="2"><c:v>Q3</c:v></c:pt>
              </c:strCache>
            </c:strRef>
          </c:cat>
          <c:val>
            <c:numRef>
              <c:f>Sheet1!$B$2:$B$4</c:f>
              <c:numCache>
                <c:formatCode>General</c:formatCode>
                <c:ptCount val="3"/>
                <c:pt idx="0"><c:v>10</c:v></c:pt>
                <c:pt idx="1"><c:v>20.5</c:v></c:pt>
                <c:pt idx="2"><c:v>30</c:v></c:pt>
              </c:numCache>
            </c:numRef>
          </c:val>
        </c:ser>
        <c:ser>
          <c:idx val="1"/>
          <c:order val="1"/>
          <c:tx>
            <c:strRef>
              <c:f>Sheet1!$C$1</c:f>
              <c:strCache>
                <c:ptCount val="1"/>
                <c:pt idx="0"><c:v>South</c:v></c:pt>
              </c:strCache>
            </c:strRef>
          </c:tx>
          <c:cat>
            <c:strRef>
              <c:f>Sheet1!$A$2:$A$4</c:f>
              <c:strCache>
                <c:ptCount val="3"/>
                <c:pt idx="0"><c:v>Q1</c:v></c:pt>
                <c:pt idx="1"><c:v>Q2</c:v></c:pt>
                <c:pt idx="2"><c:v>Q3</c:v></c:pt>
              </c:strCache>
            </c:strRef>
          </c:cat>
          <c:val>
            <c:numRef>
              <c:f>Sheet1!$C$2:$C$4</c:f>
              <c:numCache>
                <c:formatCode>General</c:formatCode>
                <c:ptCount val="3"/>
                <c:pt idx="0"><c:v>12</c:v></c:pt>
                <c:pt idx="1"><c:v>18</c:v></c:pt>
                <c:pt idx="2"><c:v>-5</c:v></c:pt>
              </c:numCache>
            </c:numRef>
          </c:val>
        </c:ser>
        <c:dLbls><c:showVal val="1"/></c:dLbls>
        <c:axId val="1"/>
        <c:axId val="2"/>
      </c:barChart>
    </c:plotArea>
    <c:legend><c:legendPos val="b"/></c:legend>`);
}

function percentStackedBarXml(): string {
  return chartSpace(`    <c:plotArea>
      <c:barChart>
        <c:barDir val="bar"/>
        <c:grouping val="percentStacked"/>
        <c:ser>
          <c:tx><c:v>North</c:v></c:tx>
          <c:cat>
            <c:multiLvlStrRef>
              <c:f>Sheet1!$A$2:$A$4</c:f>
              <c:multiLvlStrCache>
                <c:ptCount val="3"/>
                <c:lvl>
                  <c:pt idx="0"><c:v>2024</c:v></c:pt>
                  <c:pt idx="1"><c:v>2024</c:v></c:pt>
                  <c:pt idx="2"><c:v>2025</c:v></c:pt>
                </c:lvl>
                <c:lvl>
                  <c:pt idx="0"><c:v>Q1</c:v></c:pt>
                  <c:pt idx="1"><c:v>Q2</c:v></c:pt>
                  <c:pt idx="2"><c:v>Q1</c:v></c:pt>
                </c:lvl>
              </c:multiLvlStrCache>
            </c:multiLvlStrRef>
          </c:cat>
          <c:val>
            <c:numLit>
              <c:ptCount val="3"/>
              <c:pt idx="0"><c:v>2</c:v></c:pt>
              <c:pt idx="1"><c:v>4</c:v></c:pt>
              <c:pt idx="2"><c:v>6</c:v></c:pt>
            </c:numLit>
          </c:val>
        </c:ser>
        <c:ser>
          <c:tx><c:v>South</c:v></c:tx>
          <c:cat>
            <c:multiLvlStrRef>
              <c:multiLvlStrCache>
                <c:ptCount val="3"/>
                <c:lvl>
                  <c:pt idx="0"><c:v>2024</c:v></c:pt>
                  <c:pt idx="1"><c:v>2024</c:v></c:pt>
                  <c:pt idx="2"><c:v>2025</c:v></c:pt>
                </c:lvl>
                <c:lvl>
                  <c:pt idx="0"><c:v>Q1</c:v></c:pt>
                  <c:pt idx="1"><c:v>Q2</c:v></c:pt>
                  <c:pt idx="2"><c:v>Q1</c:v></c:pt>
                </c:lvl>
              </c:multiLvlStrCache>
            </c:multiLvlStrRef>
          </c:cat>
          <c:val>
            <c:numRef>
              <c:numCache>
                <c:ptCount val="3"/>
                <c:pt idx="0"><c:v>3</c:v></c:pt>
                <c:pt idx="1"><c:v>6</c:v></c:pt>
                <c:pt idx="2"><c:v>9</c:v></c:pt>
              </c:numCache>
            </c:numRef>
          </c:val>
        </c:ser>
      </c:barChart>
    </c:plotArea>`);
}

function lineChartXml(): string {
  return chartSpace(`    <c:title>
      <c:tx>
        <c:strRef>
          <c:strCache>
            <c:ptCount val="1"/>
            <c:pt idx="0"><c:v>Trend Title</c:v></c:pt>
          </c:strCache>
        </c:strRef>
      </c:tx>
    </c:title>
    <c:plotArea>
      <c:lineChart>
        <c:grouping val="stacked"/>
        <c:ser>
          <c:tx><c:v>Trend</c:v></c:tx>
          <c:spPr>
            <a:ln w="28575"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:ln>
          </c:spPr>
          <c:cat>
            <c:strLit>
              <c:ptCount val="2"/>
              <c:pt idx="0"><c:v>A</c:v></c:pt>
              <c:pt idx="1"><c:v>B</c:v></c:pt>
            </c:strLit>
          </c:cat>
          <c:val>
            <c:numRef>
              <c:numCache>
                <c:ptCount val="4"/>
                <c:pt idx="0"><c:v>1</c:v></c:pt>
                <c:pt idx="2"><c:v>3</c:v></c:pt>
              </c:numCache>
            </c:numRef>
          </c:val>
        </c:ser>
      </c:lineChart>
    </c:plotArea>`);
}

function pieChartXml(kind: "pie" | "doughnut"): string {
  return chartSpace(`    <c:plotArea>
      <c:${kind}Chart>
        <c:varyColors val="1"/>
        <c:ser>
          <c:tx><c:v>Share</c:v></c:tx>
          <c:spPr><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></c:spPr>
          <c:cat>
            <c:strCache>
              <c:ptCount val="3"/>
              <c:pt idx="0"><c:v>Alpha</c:v></c:pt>
              <c:pt idx="1"><c:v>Beta</c:v></c:pt>
              <c:pt idx="2"><c:v>Gamma</c:v></c:pt>
            </c:strCache>
          </c:cat>
          <c:val>
            <c:numRef>
              <c:numCache>
                <c:ptCount val="3"/>
                <c:pt idx="0"><c:v>1</c:v></c:pt>
                <c:pt idx="1"><c:v>2</c:v></c:pt>
                <c:pt idx="2"><c:v>3</c:v></c:pt>
              </c:numCache>
            </c:numRef>
          </c:val>
        </c:ser>
        <c:dLbls><c:showPercent val="1"/></c:dLbls>
        <c:firstSliceAng val="90"/>
        ${kind === "doughnut" ? '<c:holeSize val="60"/>' : ""}
      </c:${kind}Chart>
    </c:plotArea>
    <c:legend><c:legendPos val="r"/></c:legend>`);
}

describe("ChartML parsing via SceneBuilder", () => {
  test("builds a clustered column chart with title, series, colors, legend and labels", async () => {
    const scene = await buildScene(columnChartXml());
    expect(scene.warnings).toEqual([]);
    const node = chartNode(scene);
    expect(node.id).toBe("10");
    expect(node.name).toBe("Chart 1");
    expect(node.opacity).toBe(1);
    expect(node.transform.x).toBeCloseTo(160, 5);
    expect(node.transform.y).toBeCloseTo(100, 5);
    expect(node.transform.width).toBeCloseTo(640, 5);
    expect(node.transform.height).toBeCloseTo(360, 5);
    expect(node.transform.rotation).toBe(0);
    expect(node.transform.flipH).toBe(false);
    expect(node.transform.flipV).toBe(false);

    const chart = node.chart;
    expect(chart.part).toBe("ppt/charts/chart1.xml");
    expect(chart.type).toBe("column");
    expect(chart.grouping).toBe("clustered");
    expect(chart.title).toBe("Quarterly Sales");
    expect(chart.categories).toEqual(["Q1", "Q2", "Q3"]);
    expect(chart.series.length).toBe(2);
    expect(chart.series[0]!.name).toBe("North");
    expect(chart.series[0]!.values).toEqual([10, 20.5, 30]);
    expect(chart.series[0]!.categories).toEqual(["Q1", "Q2", "Q3"]);
    expect(chart.series[0]!.color).toEqual({ r: 255, g: 0, b: 0, a: 1 });
    expect(chart.series[1]!.name).toBe("South");
    expect(chart.series[1]!.values).toEqual([12, 18, -5]);
    expect(chart.series[1]!.color).toBeUndefined();
    expect(chart.palette).toBeDefined();
    expect(chart.palette!.length).toBe(8);
    expect(chart.palette![0]).toEqual({ r: 0x44, g: 0x72, b: 0xc4, a: 1 });
    expect(chart.palette![1]).toEqual({ r: 0xed, g: 0x7d, b: 0x31, a: 1 });
    expect(chart.legend).toEqual({ position: "bottom" });
    expect(chart.dataLabels).toEqual({
      showValue: true,
      showCategoryName: false,
      showSeriesName: false,
      showPercent: false,
    });
    expect(JSON.parse(JSON.stringify(scene))).toEqual(scene);
  });

  test("parses horizontal percent-stacked bar with multi-level categories and literal values", async () => {
    const scene = await buildScene(percentStackedBarXml());
    expect(scene.warnings).toEqual([]);
    const chart = chartNode(scene).chart;
    expect(chart.type).toBe("bar");
    expect(chart.grouping).toBe("percentStacked");
    expect(chart.categoryLevels).toEqual([
      ["2024", "2024", "2025"],
      ["Q1", "Q2", "Q1"],
    ]);
    expect(chart.categories).toEqual([
      "2024 / Q1",
      "2024 / Q2",
      "2025 / Q1",
    ]);
    expect(chart.series.length).toBe(2);
    expect(chart.series[0]!.name).toBe("North");
    expect(chart.series[0]!.values).toEqual([2, 4, 6]);
    expect(chart.series[1]!.name).toBe("South");
    expect(chart.series[1]!.values).toEqual([3, 6, 9]);
    expect(chart.legend).toBeUndefined();
  });

  test("parses stacked line with cached gaps, str title, line color and category padding", async () => {
    const scene = await buildScene(lineChartXml());
    expect(scene.warnings).toEqual([]);
    const chart = chartNode(scene).chart;
    expect(chart.type).toBe("line");
    expect(chart.grouping).toBe("stacked");
    expect(chart.title).toBe("Trend Title");
    expect(chart.series.length).toBe(1);
    const series = chart.series[0]!;
    expect(series.name).toBe("Trend");
    expect(series.values).toEqual([1, null, 3, null]);
    expect(series.categories).toEqual(["A", "B"]);
    expect(series.color).toEqual({ r: 0, g: 255, b: 0, a: 1 });
    expect(chart.categories).toEqual(["A", "B", "3", "4"]);
  });

  test("parses pie and doughnut charts with scheme colors, angles, hole size and percent labels", async () => {
    const pieScene = await buildScene(pieChartXml("pie"));
    expect(pieScene.warnings).toEqual([]);
    const pie = chartNode(pieScene).chart;
    expect(pie.type).toBe("pie");
    expect(pie.grouping).toBe("standard");
    expect(pie.categories).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(pie.series[0]!.values).toEqual([1, 2, 3]);
    expect(pie.series[0]!.color).toEqual({ r: 237, g: 125, b: 49, a: 1 });
    expect(pie.firstSliceAngle).toBe(90);
    expect(pie.holeSize).toBeUndefined();
    expect(pie.dataLabels).toEqual({
      showValue: false,
      showCategoryName: false,
      showSeriesName: false,
      showPercent: true,
    });
    expect(pie.legend).toEqual({ position: "right" });

    const doughnutScene = await buildScene(pieChartXml("doughnut"));
    expect(doughnutScene.warnings).toEqual([]);
    const doughnut = chartNode(doughnutScene).chart;
    expect(doughnut.type).toBe("doughnut");
    expect(doughnut.grouping).toBe("standard");
    expect(doughnut.holeSize).toBeCloseTo(0.6, 6);
    expect(doughnut.firstSliceAngle).toBe(90);
  });

  test("parses area, scatter and ofPie variants directly", () => {
    const warnings: string[] = [];
    const options = {
      colorCtx: { colors: {}, clrMap: {} },
      warn: (message: string) => warnings.push(message),
    };
    const area = parseChartXml(
      parseXml(
        chartSpace(`<c:plotArea><c:areaChart><c:grouping val="percentStacked"/>
          <c:ser><c:tx><c:v>Area</c:v></c:tx>
            <c:val><c:numLit><c:ptCount val="2"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numLit></c:val>
          </c:ser></c:areaChart></c:plotArea>`),
      ),
      options,
      "ppt/charts/area.xml",
    );
    expect(area?.type).toBe("area");
    expect(area?.grouping).toBe("percentStacked");
    expect(area?.part).toBe("ppt/charts/area.xml");

    const scatter = parseChartXml(
      parseXml(
        chartSpace(`<c:plotArea><c:scatterChart>
          <c:ser><c:tx><c:v>Points</c:v></c:tx>
            <c:xVal><c:numLit><c:ptCount val="3"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2.5</c:v></c:pt><c:pt idx="2"><c:v>4</c:v></c:pt></c:numLit></c:xVal>
            <c:yVal><c:numLit><c:ptCount val="3"/><c:pt idx="0"><c:v>5</c:v></c:pt><c:pt idx="1"><c:v>7</c:v></c:pt><c:pt idx="2"><c:v>6</c:v></c:pt></c:numLit></c:yVal>
          </c:ser></c:scatterChart></c:plotArea>`),
      ),
      options,
      "ppt/charts/scatter.xml",
    );
    expect(scatter?.type).toBe("scatter");
    expect(scatter?.grouping).toBe("standard");
    expect(scatter?.categories).toEqual(["1", "2.5", "4"]);
    expect(scatter?.series[0]!.values).toEqual([5, 7, 6]);

    const ofPie = parseChartXml(
      parseXml(
        chartSpace(`<c:plotArea><c:ofPieChart>
          <c:ser><c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>2</c:v></c:pt></c:numLit></c:val></c:ser>
        </c:ofPieChart></c:plotArea>`),
      ),
      options,
    );
    expect(ofPie?.type).toBe("pie");
    expect(warnings.some((w) => w.includes("ofPieChart"))).toBe(true);
  });

  test("maps frame rotation and flip from graphicFrame transform", async () => {
    const scene = await buildScene(columnChartXml(), (files) => {
      files["ppt/slides/slide1.xml"] = slideXml(
        "rId2",
        'rot="5400000" flipH="1"',
      );
    });
    const node = chartNode(scene);
    expect(node.transform.rotation).toBe(90);
    expect(node.transform.flipH).toBe(true);
    expect(node.transform.flipV).toBe(false);
  });
});

describe("ChartML warning paths", () => {
  test("broken chart relationship warns and skips without throwing", async () => {
    const scene = await buildScene(columnChartXml(), (files) => {
      files["ppt/slides/_rels/slide1.xml.rels"] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`;
    });
    expect(scene.nodes.length).toBe(0);
    expect(
      scene.warnings.some((w) =>
        w.includes('chart "Chart 1" references missing relationship rId2 (skipped)'),
      ),
    ).toBe(true);
  });

  test("missing chart part warns and skips", async () => {
    const scene = await buildScene(columnChartXml(), (files) => {
      delete files["ppt/charts/chart1.xml"];
    });
    expect(scene.nodes.length).toBe(0);
    expect(
      scene.warnings.some((w) =>
        w.includes('chart "Chart 1" part not found (ppt/charts/chart1.xml)'),
      ),
    ).toBe(true);
  });

  test("malformed chart XML warns and skips", async () => {
    const scene = await buildScene("<c:chartSpace");
    expect(scene.nodes.length).toBe(0);
    expect(
      scene.warnings.some((w) =>
        w.includes('chart "Chart 1" could not be parsed'),
      ),
    ).toBe(true);
  });

  test("unsupported chart type warns and skips the chart", async () => {
    const radar = chartSpace(`<c:plotArea><c:radarChart>
      <c:ser><c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>1</c:v></c:pt></c:numLit></c:val></c:ser>
    </c:radarChart></c:plotArea>`);
    const scene = await buildScene(radar);
    expect(scene.nodes.length).toBe(0);
    expect(
      scene.warnings.some((w) =>
        w.includes('unsupported chart type "radarChart" (skipped)'),
      ),
    ).toBe(true);
  });

  test("3D chart falls back to 2D with a warning", async () => {
    const bar3d = chartSpace(`<c:plotArea><c:bar3DChart>
      <c:barDir val="col"/>
      <c:grouping val="clustered"/>
      <c:ser><c:tx><c:v>S1</c:v></c:tx>
        <c:cat><c:strLit><c:ptCount val="2"/><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strLit></c:cat>
        <c:val><c:numLit><c:ptCount val="2"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numLit></c:val>
      </c:ser>
    </c:bar3DChart></c:plotArea>`);
    const scene = await buildScene(bar3d);
    const chart = chartNode(scene).chart;
    expect(chart.type).toBe("column");
    expect(chart.grouping).toBe("clustered");
    expect(chart.series[0]!.values).toEqual([1, 2]);
    expect(
      scene.warnings.some((w) =>
        w.includes('3D chart "bar3DChart" rendered as a 2D approximation'),
      ),
    ).toBe(true);
  });

  test("combo chart renders the first chart type and warns", async () => {
    const combo = chartSpace(`<c:plotArea>
      <c:barChart>
        <c:barDir val="col"/>
        <c:ser><c:tx><c:v>Bars</c:v></c:tx>
          <c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>4</c:v></c:pt></c:numLit></c:val>
        </c:ser>
      </c:barChart>
      <c:lineChart>
        <c:ser><c:tx><c:v>Line</c:v></c:tx>
          <c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>2</c:v></c:pt></c:numLit></c:val>
        </c:ser>
      </c:lineChart>
    </c:plotArea>`);
    const scene = await buildScene(combo);
    const chart = chartNode(scene).chart;
    expect(chart.type).toBe("column");
    expect(chart.series[0]!.name).toBe("Bars");
    expect(
      scene.warnings.some((w) =>
        w.includes("combo chart contains multiple chart types"),
      ),
    ).toBe(true);
  });

  test("series without cached values is skipped with a warning", async () => {
    const xml = chartSpace(`<c:plotArea><c:barChart>
      <c:ser><c:tx><c:v>Empty</c:v></c:tx><c:val><c:numRef><c:numCache><c:ptCount val="0"/></c:numCache></c:numRef></c:val></c:ser>
      <c:ser><c:tx><c:v>Full</c:v></c:tx><c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>7</c:v></c:pt></c:numLit></c:val></c:ser>
    </c:barChart></c:plotArea>`);
    const scene = await buildScene(xml);
    const chart = chartNode(scene).chart;
    expect(chart.series.length).toBe(1);
    expect(chart.series[0]!.name).toBe("Full");
    expect(
      scene.warnings.some((w) =>
        w.includes('series "Empty" has no cached values (skipped)'),
      ),
    ).toBe(true);
  });
});
