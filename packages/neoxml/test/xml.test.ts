import { describe, expect, test } from "bun:test";
import {
  attr,
  attrNS,
  attrWithNamespace,
  childNamed,
  childrenNamed,
  parseXml,
  resolveNamespacePrefix,
  textContent,
} from "../src/xml/parse.ts";
import type { XmlElement, XmlNode } from "../src/xml/parse.ts";

/** Depth-first list of an element and all descendant elements. */
function allElements(el: XmlElement, out: XmlElement[] = []): XmlElement[] {
  out.push(el);
  for (const c of el.children) {
    if (c.kind === "element") allElements(c, out);
  }
  return out;
}

/** Collects every text node in the tree. */
function allTextNodes(el: XmlElement, out: string[] = []): string[] {
  for (const c of el.children) {
    if (c.kind === "text") out.push(c.text);
    else allTextNodes(c, out);
  }
  return out;
}

function elementChildren(nodes: XmlNode[]): XmlElement[] {
  return nodes.filter((n): n is XmlElement => n.kind === "element");
}

const SLIDE_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld name="Slide 1">
    <p:spTree>
      <p:sp>
        <p:txBody>
          <a:bodyPr/>
          <a:p>
            <a:r><a:t>Hello</a:t></a:r>
            <a:br/>
            <a:r><a:t>World</a:t></a:r>
          </a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;

describe("parseXml: basic structure and namespaces", () => {
  test("parses a namespaced slide tree", () => {
    const root = parseXml(SLIDE_XML);
    expect(root.kind).toBe("element");
    expect(root.name).toBe("p:sld");
    expect(root.local).toBe("sld");
    // The XML declaration is skipped; root is <p:sld>.
    expect(root.attrs["xmlns:p"]).toBe(
      "http://schemas.openxmlformats.org/presentationml/2006/main",
    );
    expect(root.attrs["xmlns:a"]).toBe(
      "http://schemas.openxmlformats.org/drawingml/2006/main",
    );
    expect(root.attrs["xmlns:r"]).toBe(
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    );
    // Indented source: root has one child, and it is an element (no whitespace text).
    expect(root.children.length).toBe(1);
    const csld = childNamed(root, "cSld")!;
    expect(csld.name).toBe("p:cSld");
    expect(csld.local).toBe("cSld");
    expect(attr(csld, "name")).toBe("Slide 1");

    const spTree = csld.children[0] as XmlElement;
    expect(spTree.name).toBe("p:spTree");
    const sp = childNamed(spTree, "sp")!;
    const txBody = childNamed(sp, "txBody")!;
    expect(txBody.children.map((c) => (c as XmlElement).local)).toEqual([
      "bodyPr",
      "p",
    ]);
    const p = childNamed(txBody, "p")!;
    // Two a:r siblings keep document order; a:br is a self-closing leaf.
    expect(elementChildren(p.children).map((c) => c.name)).toEqual([
      "a:r",
      "a:br",
      "a:r",
    ]);
    const runs = childrenNamed(p, "r");
    expect(runs.length).toBe(2);
    expect(textContent(runs[0])).toBe("Hello");
    expect(textContent(runs[1])).toBe("World");
    const br = childNamed(p, "br")!;
    expect(br.children).toEqual([]);
    expect(textContent(p)).toBe("HelloWorld");
  });

  test("childrenNamed filters by local name across prefixes and keeps order", () => {
    const doc = parseXml(
      `<root><a:x id="1"/><b:x id="2"/><x id="3"/><y id="4"/></root>`,
    );
    const xs = childrenNamed(doc, "x");
    expect(xs.map((e) => attr(e, "id"))).toEqual(["1", "2", "3"]);
    expect(xs.map((e) => e.name)).toEqual(["a:x", "b:x", "x"]);
    expect(xs.map((e) => e.local)).toEqual(["x", "x", "x"]);
    expect(attr(childNamed(doc, "x"), "id")).toBe("1");
    expect(childNamed(doc, "nope")).toBeUndefined();
    expect(childrenNamed(doc, "nope")).toEqual([]);
    // Only direct children, not deeper descendants.
    expect(childrenNamed(xs[0]!, "x")).toEqual([]);
    // Unprefixed elements use their own name as the local part.
    expect(childNamed(doc, "y")!.local).toBe("y");
  });

  test("single root, self-closing root and local names", () => {
    const root = parseXml(`<root/>`);
    expect(root.name).toBe("root");
    expect(root.local).toBe("root");
    expect(root.attrs).toEqual({});
    expect(root.children).toEqual([]);

    const prefixed = parseXml(`<ns:Root attr="v"/>`);
    expect(prefixed.name).toBe("ns:Root");
    expect(prefixed.local).toBe("Root");
    expect(prefixed.children).toEqual([]);
  });

  test("textContent concatenates all descendant text in document order", () => {
    const doc = parseXml(
      `<root>Hello <b>bold <i>italic</i></b> end</root>`,
    );
    expect(textContent(doc)).toBe("Hello bold italic end");
    expect(doc.children.map((c) => c.kind)).toEqual([
      "text",
      "element",
      "text",
    ]);
    expect(textContent(childNamed(doc, "b"))).toBe("bold italic");
    expect(textContent(childNamed(childNamed(doc, "b")!, "i"))).toBe("italic");
    // Empty element yields the empty string.
    expect(textContent(parseXml(`<empty/>`))).toBe("");
  });

  test("helpers are null/undefined safe", () => {
    expect(childrenNamed(null, "a")).toEqual([]);
    expect(childrenNamed(undefined, "a")).toEqual([]);
    expect(childNamed(null, "a")).toBeUndefined();
    expect(childNamed(undefined, "a")).toBeUndefined();
    expect(attr(null, "id")).toBeUndefined();
    expect(attr(undefined, "id")).toBeUndefined();
    expect(attrNS(null, "id")).toBeUndefined();
    expect(attrNS(undefined, "id")).toBeUndefined();
    expect(textContent(null)).toBe("");
    expect(textContent(undefined)).toBe("");
  });

  test("deeply nested documents do not overflow the stack", () => {
    const depth = 600;
    const xml = `${"<n>".repeat(depth)}leaf${"</n>".repeat(depth)}`;
    const doc = parseXml(xml);
    expect(textContent(doc)).toBe("leaf");
    let cur: XmlElement | undefined = doc;
    let levels = 1;
    while ((cur = childNamed(cur, "n")) !== undefined) levels++;
    expect(levels).toBe(depth);
  });
});

describe("whitespace handling", () => {
  test("preserves whitespace inside leaf text exactly", () => {
    const doc = parseXml(
      `<root><a:t>  hello  world </a:t><a:t>   </a:t><a:t>\n\t </a:t><a:t> </a:t></root>`,
    );
    const ts = childrenNamed(doc, "t");
    expect(ts.length).toBe(4);
    expect(textContent(ts[0]!)).toBe("  hello  world ");
    expect(ts[0]!.children).toEqual([
      { kind: "text", text: "  hello  world " },
    ]);
    // Leaf element containing only whitespace keeps its text node.
    expect(ts[1]!.children).toEqual([{ kind: "text", text: "   " }]);
    expect(ts[2]!.children).toEqual([{ kind: "text", text: "\n\t " }]);
    expect(ts[3]!.children).toEqual([{ kind: "text", text: " " }]);
  });

  test("indented multi-line XML has no whitespace-only text nodes", () => {
    const doc = parseXml(SLIDE_XML);
    for (const el of allElements(doc)) {
      for (const c of el.children) {
        if (c.kind === "text") {
          expect(c.text.trim().length).toBeGreaterThan(0);
        }
      }
    }
    expect(allTextNodes(doc)).toEqual(["Hello", "World"]);
  });

  test("whitespace around comments, PIs and declarations is dropped", () => {
    const xml = `\n  <?xml version="1.0"?>\n  <!-- leading -->\n  <root>\n    <!-- c -->\n    <a/>\n  </root>\n  <!-- trailing -->\n`;
    const doc = parseXml(xml);
    expect(doc.children.length).toBe(1);
    expect((doc.children[0] as XmlElement).name).toBe("a");
    expect(allTextNodes(doc)).toEqual([]);
  });

  test("mixed content keeps non-whitespace text and drops inter-element gaps", () => {
    const doc = parseXml(`<root>  <a/>  <b>x</b>  tail  </root>`);
    expect(doc.children.map((c) => c.kind)).toEqual([
      "element",
      "element",
      "text",
    ]);
    expect(elementChildren(doc.children).map((c) => c.name)).toEqual([
      "a",
      "b",
    ]);
    expect(textContent(doc)).toBe("x  tail  ");

    const doc2 = parseXml(`<root>lead<a/>mid<b/>end</root>`);
    expect(doc2.children.map((c) => c.kind)).toEqual([
      "text",
      "element",
      "text",
      "element",
      "text",
    ]);
    expect(textContent(doc2)).toBe("leadmidend");
  });

  test("entity-encoded whitespace in a leaf is preserved", () => {
    const doc = parseXml(`<root><a:t>&#32;&#32;</a:t></root>`);
    const t = childNamed(doc, "t")!;
    expect(t.children).toEqual([{ kind: "text", text: "  " }]);
  });

  test("self-closing and empty elements have no children", () => {
    const doc = parseXml(`<root><a/><b /><c x="1"/><d x='2' /></root>`);
    expect(elementChildren(doc.children).map((c) => c.name)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    for (const c of elementChildren(doc.children)) {
      expect(c.children).toEqual([]);
    }
    expect(attr(childNamed(doc, "d"), "x")).toBe("2");
  });
});

describe("attributes", () => {
  test("single quotes, double quotes, whitespace and '>' inside values", () => {
    const doc = parseXml(
      `<root><item single='a "quoted" value' double="x > y &amp; z &lt;tag&gt; &quot;q&quot; &apos;p&apos;" angle="1 < 2 > 0" empty="" multi = 'line1\nline2' ns:flag="yes"/></root>`,
    );
    const item = childNamed(doc, "item")!;
    expect(attr(item, "single")).toBe(`a "quoted" value`);
    expect(attr(item, "double")).toBe(`x > y & z <tag> "q" 'p'`);
    expect(attr(item, "angle")).toBe("1 < 2 > 0");
    expect(attr(item, "empty")).toBe("");
    expect(attr(item, "multi")).toBe("line1\nline2");
    expect(attr(item, "ns:flag")).toBe("yes");
    expect(attr(item, "missing")).toBeUndefined();
    // Attribute declaration order is preserved.
    expect(Object.keys(item.attrs)).toEqual([
      "single",
      "double",
      "angle",
      "empty",
      "multi",
      "ns:flag",
    ]);
  });

  test("attribute values must not need escaping of '>' in the parser", () => {
    const doc = parseXml(`<root a="a>b>c" b='d>e' c=""/>`);
    expect(attr(doc, "a")).toBe("a>b>c");
    expect(attr(doc, "b")).toBe("d>e");
    expect(attr(doc, "c")).toBe("");
    expect(doc.children).toEqual([]);
  });

  test("attr vs attrNS: sldId with both id= and r:id=", () => {
    const doc = parseXml(
      `<p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst>`,
    );
    const ids = childrenNamed(doc, "sldId");
    expect(ids.length).toBe(2);
    const first = ids[0]!;
    expect(attr(first, "id")).toBe("256");
    expect(attr(first, "r:id")).toBe("rId2");
    expect(attrNS(first, "id")).toBe("rId2");
    expect(attrNS(first, "rId")).toBeUndefined();
    expect(attrNS(ids[1]!, "id")).toBe("rId3");
  });

  test("attrNS matches only prefixed attributes and returns the first match", () => {
    const doc = parseXml(
      `<a:blip r:embed="rId7" xmlns:r="http://x" id="plain" r:link="rId8"/>`,
    );
    expect(attrNS(doc, "embed")).toBe("rId7");
    expect(attrNS(doc, "link")).toBe("rId8");
    // Unprefixed "id" must not match, and neither does the "xmlns:r" URI for "r:..."
    expect(attrNS(doc, "id")).toBeUndefined();
    expect(attr(doc, "r:embed")).toBe("rId7");

    const unprefixed = parseXml(`<x id="9" type="foo"/>`);
    expect(attrNS(unprefixed, "id")).toBeUndefined();
    expect(attrNS(unprefixed, "type")).toBeUndefined();
    expect(attr(unprefixed, "id")).toBe("9");

    // First prefixed attribute ending in ":id" in declaration order wins.
    const multi = parseXml(`<x a:id="1" b:id="2"/>`);
    expect(attrNS(multi, "id")).toBe("1");
    expect(attrNS(multi, "other")).toBeUndefined();
  });

  test("attrWithNamespace resolves the prefix binding in scope", () => {
    const uri = "http://schemas.microsoft.com/office/powerpoint/2010/main";
    const root = parseXml(
      `<p:sld xmlns:p="urn:p" xmlns:q="${uri}"><p:transition q:dur="2000" dur="9"/></p:sld>`,
    );
    const tr = childNamed(root, "transition")!;
    expect(attrWithNamespace(tr, "dur", uri, [root.attrs, tr.attrs])).toBe("2000");
    // Unprefixed dur never matches, even if the URI is the default namespace.
    expect(attrWithNamespace(tr, "dur", "urn:p", [root.attrs, tr.attrs])).toBeUndefined();

    const wrong = parseXml(
      '<p:sld xmlns:p14="http://example.com/wrong"><p:transition p14:dur="2799"/></p:sld>',
    );
    expect(
      attrWithNamespace(childNamed(wrong, "transition"), "dur", uri),
    ).toBeUndefined();

    // Innermost xmlns declaration shadows outer bindings.
    const shadowed = parseXml(
      `<p:sld xmlns:p="${uri}"><p:transition xmlns:p="http://example.com/wrong" p:dur="5"/></p:sld>`,
    );
    const tr2 = childNamed(shadowed, "transition")!;
    expect(attrWithNamespace(tr2, "dur", uri, [shadowed.attrs, tr2.attrs])).toBeUndefined();
    const rebound = parseXml(
      `<p:sld xmlns:p="http://example.com/wrong"><p:transition xmlns:p="${uri}" p:dur="5"/></p:sld>`,
    );
    const tr3 = childNamed(rebound, "transition")!;
    expect(attrWithNamespace(tr3, "dur", uri, [rebound.attrs, tr3.attrs])).toBe("5");

    // Null/undefined and empty local names are safe.
    expect(attrWithNamespace(null, "dur", uri)).toBeUndefined();
    expect(attrWithNamespace(tr, "", uri, [root.attrs, tr.attrs])).toBeUndefined();
  });

  test("resolveNamespacePrefix supports default and prefixed xmlns declarations", () => {
    const scopes: Array<Record<string, string>> = [
      { xmlns: "urn:default", "xmlns:a": "urn:a" },
      { "xmlns:a": "urn:inner" },
    ];
    expect(resolveNamespacePrefix("", scopes)).toBe("urn:default");
    expect(resolveNamespacePrefix("a", scopes)).toBe("urn:inner");
    expect(resolveNamespacePrefix("b", scopes)).toBeUndefined();
    expect(resolveNamespacePrefix("a", [])).toBeUndefined();
  });

  test("prototype-named attributes do not leak through lookups", () => {
    const doc = parseXml(`<x id="1" toString="t"/>`);
    expect(attr(doc, "toString")).toBe("t");
    expect(attr(doc, "constructor")).toBeUndefined();
    expect(attr(doc, "hasOwnProperty")).toBeUndefined();
    expect(attrNS(doc, "id")).toBeUndefined();

    const proto = parseXml(`<x __proto__="safe" id="2"/>`);
    expect(attr(proto, "__proto__")).toBe("safe");
    expect(attr(proto, "id")).toBe("2");
    expect(Object.getPrototypeOf(proto.attrs)).toBe(Object.prototype);
  });

  test("duplicate attribute names: last declaration wins", () => {
    const doc = parseXml(`<x a="1" a="2" b="3" a="4"/>`);
    expect(attr(doc, "a")).toBe("4");
    expect(attr(doc, "b")).toBe("3");
    expect(Object.keys(doc.attrs)).toEqual(["a", "b"]);
  });
});

describe("entities", () => {
  test("named entities in text", () => {
    const doc = parseXml(
      `<t>Tom &amp; Jerry &lt;3 &gt; &quot;q&quot; &apos;a&apos;</t>`,
    );
    expect(textContent(doc)).toBe(`Tom & Jerry <3 > "q" 'a'`);
  });

  test("decimal and hex character references, including astral planes", () => {
    const doc = parseXml(
      `<t>&#65;&#x42;&#x43; &#x1F600; &#128512; &#x0A;&#9;&#x20AC;&#8364;</t>`,
    );
    expect(textContent(doc)).toBe("ABC 😀 😀 \n\t€€");
    // Astral code point became a surrogate pair.
    expect(textContent(doc).includes("\u{1F600}")).toBe(true);
    // Leading zeros are allowed in character references.
    expect(textContent(parseXml(`<t>&#x000041;&#0000066;</t>`))).toBe("AB");
  });

  test("entities in attribute values", () => {
    const doc = parseXml(
      `<x a="1 &lt; 2 &amp;&amp; 3 &gt; 2" b='&#x41;&#66;&quot;&apos;'/>`,
    );
    expect(attr(doc, "a")).toBe("1 < 2 && 3 > 2");
    expect(attr(doc, "b")).toBe(`AB"'`);
  });

  test("a leading byte order mark is tolerated", () => {
    const doc = parseXml(`\uFEFF<?xml version="1.0"?><root>ok</root>`);
    expect(doc.name).toBe("root");
    expect(textContent(doc)).toBe("ok");
  });

  test("text without '&' passes through untouched, including unicode", () => {
    const clean = `Ünïcode ✓ 日本語 — 100% done`;
    const doc = parseXml(`<root><t>${clean}</t></root>`);
    expect(childNamed(doc, "t")!.children).toEqual([
      { kind: "text", text: clean },
    ]);
  });
});

describe("comments, CDATA, declarations and DOCTYPE", () => {
  test("skips XML declaration, PIs, comments and DOCTYPE with internal subset", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Word.Document"?>
<!DOCTYPE root [
  <!ELEMENT root ANY>
  <!ENTITY greeting "hello > world">
  <!-- a comment with > and ] inside the DTD -->
  <!ATTLIST root id CDATA #IMPLIED>
]>
<!-- leading comment -->
<root>
  <!-- inner comment -->
  <?pi some data ?>
  <a id="1">ok</a>
</root>
<!-- trailing comment -->
<?trailing pi?>`;
    const doc = parseXml(xml);
    expect(doc.name).toBe("root");
    expect(doc.children.length).toBe(1);
    expect(attr(childNamed(doc, "a"), "id")).toBe("1");
    expect(textContent(doc)).toBe("ok");
    // DOCTYPE without an internal subset is skipped as well.
    expect(textContent(parseXml(`<!DOCTYPE html><html>hi</html>`))).toBe(
      "hi",
    );
  });

  test("CDATA content stays text, including tags, entities and brackets", () => {
    const doc = parseXml(
      `<root><a><![CDATA[<tags> & raw text ] and > here]]> after</a></root>`,
    );
    const a = childNamed(doc, "a")!;
    expect(a.children).toEqual([
      { kind: "text", text: "<tags> & raw text ] and > here after" },
    ]);
    expect(textContent(a)).toBe("<tags> & raw text ] and > here after");
  });

  test("adjacent text, CDATA, comments and PIs merge into one text node", () => {
    const doc = parseXml(
      `<root><b>pre<![CDATA[ middle ]]>&amp; post</b><c>before<!-- c -->after</c><d><?pi inside?>text<![CDATA[!]]></d><e><!-- only comment --></e></root>`,
    );
    const b = childNamed(doc, "b")!;
    expect(b.children.length).toBe(1);
    expect(b.children[0]).toEqual({
      kind: "text",
      text: "pre middle & post",
    });
    const c = childNamed(doc, "c")!;
    expect(c.children).toEqual([{ kind: "text", text: "beforeafter" }]);
    const d = childNamed(doc, "d")!;
    expect(d.children).toEqual([{ kind: "text", text: "text!" }]);
    const e = childNamed(doc, "e")!;
    expect(e.children).toEqual([]);
  });

  test("whitespace-only CDATA content is preserved", () => {
    const doc = parseXml(`<root><t><![CDATA[   ]]></t></root>`);
    expect(childNamed(doc, "t")!.children).toEqual([
      { kind: "text", text: "   " },
    ]);
  });

  test("leading whitespace before CDATA inside an empty leaf is preserved", () => {
    const doc = parseXml(`<root><t>  <![CDATA[x]]>  </t></root>`);
    // Leading "  " is kept (empty parent, next token is character data);
    // trailing "  " is dropped because the parent already has a text child.
    expect(childNamed(doc, "t")!.children).toEqual([
      { kind: "text", text: "  x" },
    ]);
  });
});

describe("malformed input", () => {
  const cases: Array<[name: string, xml: string, pattern: RegExp]> = [
    [
      "mismatched closing tag",
      "<root><a></b></root>",
      /mismatched closing tag <\/b>, expected <\/a>/,
    ],
    [
      "mismatched nested closing tag",
      "<root><a><b></a></b></root>",
      /mismatched closing tag <\/a>, expected <\/b>/,
    ],
    [
      "unterminated attribute quote (double)",
      '<root a="oops></root>',
      /unterminated attribute quote for 'a'/,
    ],
    [
      "unterminated attribute quote (single)",
      "<root a='oops></root>",
      /unterminated attribute quote for 'a'/,
    ],
    ["unterminated start tag", "<root a='1'", /unterminated start tag <root>/],
    ["unterminated start tag at EOF", "<root", /unterminated start tag <root>/],
    ["unclosed child element", "<root><a>", /unclosed element <a>/],
    [
      "extra closing tag",
      "<root/></root>",
      /unexpected closing tag <\/root> with no open element/,
    ],
    ["extra closing tag after root", "<root></root></root>", /unexpected closing tag/],
    ["multiple root elements", "<a/><b/>", /multiple root elements/],
    ["text before root", "hello<root/>", /text before the root element/],
    ["text after root", "<root/>trailing", /text after the root element/],
    ["empty document", "", /no root element found/],
    ["whitespace-only document", "  \n\t \r\n", /no root element found/],
    [
      "declaration and comment only",
      `<?xml version="1.0"?>\n<!-- nothing here -->`,
      /no root element found/,
    ],
    ["empty start tag name", "<>", /expected element name after '<'/],
    ["empty closing tag name", "<root></>", /expected element name in closing tag/],
    [
      "unterminated comment",
      "<root><!-- oops</root>",
      /unterminated comment/,
    ],
    [
      "unterminated CDATA",
      "<root><![CDATA[oops</root>",
      /unterminated CDATA section/,
    ],
    [
      "unterminated processing instruction",
      "<?xml version='1.0'<root/>",
      /unterminated processing instruction/,
    ],
    [
      "unterminated DOCTYPE",
      "<!DOCTYPE root [ <!ELEMENT root ANY> <root/>",
      /unterminated DOCTYPE declaration/,
    ],
    [
      "unsupported markup declaration",
      "<root><!FOO></root>",
      /unsupported or malformed markup declaration/,
    ],
    ["unquoted attribute", "<root a=1/>", /expected quoted value for attribute 'a'/],
    ["missing '=' after attribute", "<root a/>", /expected '=' after attribute 'a'/],
    ["stray slash in tag", "<root / >", /expected '>' after '\/'/],
    ["empty attribute value at EOF", "<root a=", /expected quoted value/],
    ["lone '<' at EOF", "<", /unexpected end of input after '<'/],
    ["CDATA before root", "<![CDATA[x]]><root/>", /CDATA section outside the root element/],
  ];

  for (const [name, xml, pattern] of cases) {
    test(`throws: ${name}`, () => {
      expect(() => parseXml(xml)).toThrow(pattern);
    });
  }

  const entityCases: Array<[name: string, xml: string, pattern: RegExp]> = [
    ["unknown entity", "<root>&bogus;</root>", /unknown entity '&bogus;'/],
    ["unterminated entity", "<root>a &amp b</root>", /unterminated entity reference/],
    ["unterminated entity at EOF", "<root>a &amp", /unterminated entity reference/],
    ["empty entity", "<root>&;</root>", /empty entity reference/],
    ["bad hex digit", "<root>&#xZZ;</root>", /invalid hex digit/],
    ["bad decimal digit", "<root>&#12x;</root>", /invalid decimal digit/],
    ["empty hex reference", "<root>&#x;</root>", /empty hex character reference/],
    ["empty decimal reference", "<root>&#;</root>", /empty numeric character reference/],
    ["code point out of range", "<root>&#x110000;</root>", /out of range/],
    ["decimal code point out of range", "<root>&#9999999;</root>", /out of range/],
    ["NUL code point", "<root>&#0;</root>", /not a valid Unicode code point/],
    ["surrogate code point", "<root>&#xD800;</root>", /not a valid Unicode code point/],
    ["unknown entity in attribute", '<root a="&nope;"/>', /unknown entity '&nope;'/],
    ["bare ampersand in attribute", '<root a="a & b"/>', /unterminated entity reference/],
  ];

  for (const [name, xml, pattern] of entityCases) {
    test(`throws: ${name}`, () => {
      expect(() => parseXml(xml)).toThrow(pattern);
    });
  }

  test("error message includes line, column, offset and a context snippet", () => {
    const xml = "<root>\n  <a>\n  </b>\n</root>";
    let caught: unknown;
    try {
      parseXml(xml);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("line 3, column 3");
    expect(message).toContain("offset 15");
    expect(message).toContain("mismatched closing tag </b>, expected </a>");
    expect(message).toContain("▸");
    expect(message).toContain("</b>");
    expect(message).toContain("XML parse error");
  });
});

describe("performance sanity", () => {
  test("parses a ~1 MB synthetic slide tree in well under a second", () => {
    const paragraph =
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title &amp; Text"/></p:nvSpPr>` +
      `<p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="en-US" sz="2400"/>` +
      `<a:t>Hello &lt;world&gt; &#169; &#x1F600;</a:t></a:r></a:p></p:txBody></p:sp>`;
    const count = 5000;
    const xml = `<p:spTree xmlns:p="p" xmlns:a="a">${paragraph.repeat(count)}</p:spTree>`;
    expect(xml.length).toBeGreaterThan(950_000);

    const start = performance.now();
    const doc = parseXml(xml);
    const elapsedMs = performance.now() - start;

    const sps = childrenNamed(doc, "sp");
    expect(sps.length).toBe(count);
    expect(textContent(sps[0]!)).toBe("Hello <world> © 😀");
    expect(textContent(sps[count - 1]!)).toBe("Hello <world> © 😀");
    expect(attr(childNamed(childNamed(sps[0]!, "nvSpPr")!, "cNvPr")!, "name")).toBe(
      "Title & Text",
    );
    // Generous bound to avoid CI flakes; locally this is a few tens of ms.
    expect(elapsedMs).toBeLessThan(1500);
  });
});
