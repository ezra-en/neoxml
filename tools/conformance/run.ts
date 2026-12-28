/**
 * neoxml conformance harness CLI (dev-only).
 *
 *   bun tools/conformance/run.ts <file-or-dir>... [options]
 *
 * Runs three independent checks over every OOXML file found:
 *   1. offline structural validation (OPC/ZIP/content types/relationships/XML/MCE)
 *   2. neoxml Presentation.open + model parse + SceneBuilder.buildAll
 *   3. DocumentFormat.OpenXml.OpenXmlValidator (if the .NET helper builds)
 * and, with --roundtrip, raw-save preservation + edit smudge + validator on output.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { type NeoxmlScanResult, scanWithNeoxml } from "./src/scan.ts";
import { type StructuralReport, validatePackageStructure } from "./src/structural.ts";
import {
  type ValidatorFileResult,
  type ValidatorReport,
  runOpenXmlValidator,
} from "./src/validator.ts";

const CONFORMANCE_DIR = join(import.meta.dir);
const OOXML_EXTS = new Set([
  ".pptx",
  ".pptm",
  ".ppsx",
  ".ppsm",
  ".potx",
  ".potm",
  ".docx",
  ".docm",
  ".dotx",
  ".dotm",
  ".xlsx",
  ".xlsm",
  ".xltx",
  ".xltm",
  ".xlsb",
  ".ods",
]);
const VALIDATOR_EXTS = new Set([
  ".pptx",
  ".pptm",
  ".ppsx",
  ".ppsm",
  ".potx",
  ".potm",
  ".docx",
  ".docm",
  ".dotx",
  ".dotm",
  ".xlsx",
  ".xlsm",
  ".xltx",
  ".xltm",
]);

interface CliOptions {
  inputs: string[];
  out: string;
  md?: string;
  roundtrip: boolean;
  validator: "auto" | "on" | "off";
  validatorFormat: string;
  concurrency: number;
  label?: string;
  check: boolean;
  allowRules: Set<string>;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    inputs: [],
    out: join(CONFORMANCE_DIR, ".cache", "last-report.json"),
    roundtrip: false,
    validator: "auto",
    validatorFormat: "Office2019",
    concurrency: 4,
    check: false,
    allowRules: new Set(),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--out":
        options.out = resolve(argv[++i]!);
        break;
      case "--md":
        options.md = resolve(argv[++i]!);
        break;
      case "--roundtrip":
        options.roundtrip = true;
        break;
      case "--validator":
        options.validator = argv[++i] as CliOptions["validator"];
        break;
      case "--validator-format":
        options.validatorFormat = argv[++i]!;
        break;
      case "--concurrency":
        options.concurrency = Number.parseInt(argv[++i]!, 10);
        break;
      case "--label":
        options.label = argv[++i];
        break;
      case "--check":
        options.check = true;
        break;
      case "--allow-rule":
        for (const rule of (argv[++i] ?? "").split(",")) {
          if (rule.trim() !== "") options.allowRules.add(rule.trim());
        }
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
        break;
      default:
        if (arg.startsWith("--")) {
          console.error(`unknown option: ${arg}`);
          process.exit(2);
        }
        options.inputs.push(resolve(arg));
    }
  }
  if (options.inputs.length === 0) {
    printHelp();
    process.exit(2);
  }
  return options;
}

function printHelp(): void {
  console.error(
    [
      "usage: bun tools/conformance/run.ts <file-or-dir>... [options]",
      "",
      "options:",
      "  --out <json>              JSON report path (default tools/conformance/.cache/last-report.json)",
      "  --md <markdown>           also write a Markdown summary",
      "  --roundtrip               run raw-save preservation, edit smoke and saved-package validation",
      "  --validator auto|on|off   OpenXmlValidator mode (default auto)",
      "  --validator-format <fmt>  Office2007|Office2010|Office2013|Office2016|Office2019|Microsoft365",
      "  --concurrency <n>         files processed in parallel (default 4)",
      "  --label <name>            label stored in the report",
      "  --check                   exit 1 on structural errors, neoxml failures or round-trip/edit failures",
      "  --allow-rule <r1,r2>      structural rule ids allowed to fail --check (repeatable)",
    ].join("\n"),
  );
}

function collectFiles(inputs: string[]): string[] {
  const out = new Set<string>();
  const visit = (path: string) => {
    const st = statSync(path);
    if (st.isDirectory()) {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        if (entry.name === "node_modules") continue;
        visit(join(path, entry.name));
      }
      return;
    }
    if (!st.isFile()) return;
    if (OOXML_EXTS.has(extname(path).toLowerCase())) out.add(path);
  };
  for (const input of inputs) {
    if (!existsSync(input)) {
      console.error(`[conformance] input not found: ${input}`);
      continue;
    }
    visit(input);
  }
  return [...out].sort();
}

interface FileReport {
  path: string;
  relPath: string;
  name: string;
  ext: string;
  bytes: number;
  structural: StructuralReport & { error?: string };
  neoxml: NeoxmlScanResult;
  validator?: {
    skipped?: string;
    result?: ValidatorFileResult;
  };
}

interface Summary {
  total: number;
  structuralErrorFiles: number;
  structuralWarningFiles: number;
  strictFiles: number;
  transitionalFiles: number;
  openOk: number;
  openFailed: number;
  parseOk: number;
  parseFailed: number;
  sceneOk: number;
  sceneFailed: number;
  hiddenSlideFiles: number;
  validator: {
    available: boolean;
    blocker?: string;
    format?: string;
    packageVersion?: string;
    filesValidated: number;
    filesWithErrors: number;
    filesOpenError: number;
    totalErrors: number;
    errorTypes: Record<string, number>;
    topGroups: Array<{
      id: string;
      part: string;
      description: string;
      count: number;
    }>;
  };
  structuralRules: Record<string, { severity: string; count: number }>;
  warningsCensus: Array<{ warning: string; count: number; files: number }>;
  features: Record<string, number>;
  roundTrip: {
    ran: boolean;
    rawSaveOk: number;
    rawSaveFailed: number;
    preserved: number;
    editAttempted: number;
    editOk: number;
    editFailed: number;
    editFailures: Array<{ file: string; error?: string; issues?: string[] }>;
    savedStructuralErrors: number;
  };
}

function aggregate(
  files: FileReport[],
  validatorInfo: {
    available: boolean;
    blocker?: string;
    report?: ValidatorReport;
  },
  roundtrip: boolean,
): Summary {
  const summary: Summary = {
    total: files.length,
    structuralErrorFiles: 0,
    structuralWarningFiles: 0,
    strictFiles: 0,
    transitionalFiles: 0,
    openOk: 0,
    openFailed: 0,
    parseOk: 0,
    parseFailed: 0,
    sceneOk: 0,
    sceneFailed: 0,
    hiddenSlideFiles: 0,
    validator: {
      available: validatorInfo.available,
      blocker: validatorInfo.blocker,
      format: validatorInfo.report?.FileFormatVersions,
      packageVersion: validatorInfo.report?.PackageVersion,
      filesValidated: 0,
      filesWithErrors: 0,
      filesOpenError: 0,
      totalErrors: 0,
      errorTypes: {},
      topGroups: [],
    },
    structuralRules: {},
    warningsCensus: [],
    features: {},
    roundTrip: {
      ran: roundtrip,
      rawSaveOk: 0,
      rawSaveFailed: 0,
      preserved: 0,
      editAttempted: 0,
      editOk: 0,
      editFailed: 0,
      editFailures: [],
      savedStructuralErrors: 0,
    },
  };

  const groupMap = new Map<
    string,
    { id: string; part: string; description: string; count: number }
  >();
  const warningFiles = new Map<string, Set<string>>();
  const warningCounts = new Map<string, number>();

  for (const file of files) {
    if (file.structural.counts.error > 0) summary.structuralErrorFiles++;
    if (file.structural.counts.warning > 0) summary.structuralWarningFiles++;
    if (file.structural.strict) summary.strictFiles++;
    if (file.structural.transitional) summary.transitionalFiles++;
    for (const f of file.structural.findings) {
      const key = `${f.severity}:${f.rule}`;
      const cur = summary.structuralRules[key];
      if (cur) cur.count++;
      else summary.structuralRules[key] = { severity: f.severity, count: 1 };
    }
    for (const [key, value] of Object.entries(file.structural.features)) {
      if (value > 0) summary.features[key] = (summary.features[key] ?? 0) + value;
    }
    if ((file.structural.features.hiddenSlides ?? 0) > 0) summary.hiddenSlideFiles++;

    const nx = file.neoxml;
    if (nx.kind === "presentation") {
      if (nx.openOk) summary.openOk++;
      else summary.openFailed++;
      if (nx.parseOk) summary.parseOk++;
      else if (nx.openOk) summary.parseFailed++;
      if (nx.sceneOk) summary.sceneOk++;
      else if (nx.openOk) summary.sceneFailed++;
      for (const w of nx.scene?.uniqueWarnings ?? []) {
        warningCounts.set(w, (warningCounts.get(w) ?? 0) + 1);
        let set = warningFiles.get(w);
        if (!set) {
          set = new Set();
          warningFiles.set(w, set);
        }
        set.add(file.relPath);
      }
    }

    const rt = nx.roundTrip;
    if (roundtrip && rt) {
      if (rt.rawSaveOk) summary.roundTrip.rawSaveOk++;
      else summary.roundTrip.rawSaveFailed++;
      if (rt.preserved) summary.roundTrip.preserved++;
      if (rt.savedStructural) {
        summary.roundTrip.savedStructuralErrors += rt.savedStructural.errors;
      }
      if (rt.edit?.attempted) {
        summary.roundTrip.editAttempted++;
        if (rt.edit.ok) summary.roundTrip.editOk++;
        else {
          summary.roundTrip.editFailed++;
          const issues = [
            rt.edit.error,
            ...(rt.edit.structuralFindings ?? []).map((f) => `${f.rule}: ${f.message}`),
          ].filter((v): v is string => Boolean(v));
          if (rt.edit.untouchedPreserved === false)
            issues.push("untouched parts were not byte-preserved");
          summary.roundTrip.editFailures.push({
            file: file.relPath,
            error: rt.edit.error,
            issues: issues.slice(0, 6),
          });
        }
      }
    }

    const vr = file.validator?.result;
    if (vr) {
      summary.validator.filesValidated++;
      if (vr.OpenError) summary.validator.filesOpenError++;
      if (vr.ErrorCount > 0) summary.validator.filesWithErrors++;
      summary.validator.totalErrors += vr.ErrorCount;
      for (const [type, count] of Object.entries(vr.ByErrorType ?? {})) {
        summary.validator.errorTypes[type] = (summary.validator.errorTypes[type] ?? 0) + count;
      }
      for (const group of vr.Groups ?? []) {
        const key = `${group.Id}|${group.Part}|${group.Description}`;
        const existing = groupMap.get(key);
        if (existing) existing.count += group.Count;
        else
          groupMap.set(key, {
            id: group.Id,
            part: group.Part,
            description: group.Description,
            count: group.Count,
          });
      }
    }
  }

  summary.warningsCensus = [...warningCounts.entries()]
    .map(([warning, count]) => ({
      warning,
      count,
      files: warningFiles.get(warning)?.size ?? 0,
    }))
    .sort((a, b) => b.files - a.files || b.count - a.count);
  summary.validator.topGroups = [...groupMap.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 25);
  summary.structuralRules = Object.fromEntries(
    Object.entries(summary.structuralRules).sort((a, b) => b[1].count - a[1].count),
  );
  summary.features = Object.fromEntries(
    Object.entries(summary.features).sort((a, b) => b[1] - a[1]),
  );
  return summary;
}

function renderMarkdown(report: {
  label?: string;
  generatedAt: string;
  summary: Summary;
  files: FileReport[];
}): string {
  const s = report.summary;
  const lines: string[] = [];
  lines.push(`# Conformance harness report${report.label ? ` — ${report.label}` : ""}`);
  lines.push("");
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---|");
  lines.push(`| Files scanned | ${s.total} |`);
  lines.push(`| Strict / Transitional | ${s.strictFiles} / ${s.transitionalFiles} |`);
  lines.push(`| Structural errors (files) | ${s.structuralErrorFiles} |`);
  lines.push(`| Structural warnings (files) | ${s.structuralWarningFiles} |`);
  lines.push(`| neoxml open ok / failed | ${s.openOk} / ${s.openFailed} |`);
  lines.push(`| neoxml parse ok / failed | ${s.parseOk} / ${s.parseFailed} |`);
  lines.push(`| neoxml scene ok / failed | ${s.sceneOk} / ${s.sceneFailed} |`);
  lines.push(`| Files with hidden slides (metadata) | ${s.hiddenSlideFiles} |`);
  lines.push(
    `| OpenXmlValidator | ${s.validator.available ? `${s.validator.packageVersion} (${s.validator.format}); ${s.validator.filesValidated} files, ${s.validator.totalErrors} errors, ${s.validator.filesWithErrors} files with errors, ${s.validator.filesOpenError} open errors` : `unavailable — ${s.validator.blocker}`} |`,
  );
  if (s.roundTrip.ran) {
    lines.push(
      `| Raw save ok / failed | ${s.roundTrip.rawSaveOk} / ${s.roundTrip.rawSaveFailed} |`,
    );
    lines.push(`| Raw parts byte-preserved | ${s.roundTrip.preserved} |`);
    lines.push(
      `| Edit smoke ok / attempted | ${s.roundTrip.editOk} / ${s.roundTrip.editAttempted} |`,
    );
    lines.push(`| Structural errors in saved packages | ${s.roundTrip.savedStructuralErrors} |`);
  }
  lines.push("");

  lines.push("## Structural findings by rule");
  lines.push("");
  lines.push("| Severity | Rule | Count |");
  lines.push("|---|---|---|");
  for (const [key, value] of Object.entries(s.structuralRules)) {
    const [severity, ...ruleParts] = key.split(":");
    lines.push(`| ${severity} | \`${ruleParts.join(":")}\` | ${value.count} |`);
  }
  if (Object.keys(s.structuralRules).length === 0) lines.push("| — | none | 0 |");
  lines.push("");

  if (s.validator.available) {
    lines.push("## OpenXmlValidator errors");
    lines.push("");
    lines.push(`| Count | Id | Part | Description |`);
    lines.push("|---|---|---|---|");
    for (const g of s.validator.topGroups) {
      lines.push(
        `| ${g.count} | \`${g.id}\` | \`${g.part}\` | ${g.description.replace(/\|/g, "\\|")} |`,
      );
    }
    if (s.validator.topGroups.length === 0) lines.push("| 0 | — | — | no validation errors |");
    lines.push("");
  }

  if (s.warningsCensus.length > 0) {
    lines.push("## neoxml scene warnings (unique, aggregated)");
    lines.push("");
    lines.push("| Files | Slides | Warning |");
    lines.push("|---|---|---|");
    for (const w of s.warningsCensus.slice(0, 25)) {
      lines.push(`| ${w.files} | ${w.count} | ${w.warning.replace(/\|/g, "\\|")} |`);
    }
    lines.push("");
  }

  if (s.roundTrip.ran) {
    lines.push("## Round-trip / edit failures");
    lines.push("");
    if (s.roundTrip.editFailures.length === 0) {
      lines.push("None.");
    } else {
      for (const f of s.roundTrip.editFailures) {
        lines.push(`- \`${f.file}\`: ${(f.issues ?? [f.error ?? "failed"]).join("; ")}`);
      }
    }
    lines.push("");
  }

  lines.push("## Files");
  lines.push("");
  lines.push("| File | Strict | Struct E/W | neoxml | Slides | Warnings | Validator |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const f of report.files) {
    const nx = f.neoxml;
    const nxStatus =
      nx.kind !== "presentation"
        ? `(${nx.kind})`
        : nx.openOk === false
          ? `open ✗ ${nx.openError ?? ""}`
          : nx.sceneOk === false
            ? `scene ✗ ${nx.sceneError ?? ""}`
            : nx.parseOk === false
              ? `parse ✗ ${nx.parseError ?? ""}`
              : "ok";
    const val = f.validator?.result
      ? f.validator.result.OpenError
        ? `open ✗`
        : `${f.validator.result.ErrorCount} err`
      : f.validator?.skipped
        ? "skipped"
        : "n/a";
    const warnings = nx.scene?.uniqueWarnings.length ?? 0;
    lines.push(
      `| \`${f.relPath}\` | ${f.structural.strict ? "S" : "T"} | ${f.structural.counts.error}/${f.structural.counts.warning} | ${nxStatus.replace(/\|/g, "\\|").replace(/\n/g, " ")} | ${nx.slideCount ?? ""} | ${warnings} | ${val} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const files = collectFiles(options.inputs);
  if (files.length === 0) {
    console.error("[conformance] no OOXML files found");
    process.exit(1);
  }
  console.error(`[conformance] ${files.length} file(s), concurrency ${options.concurrency}`);

  const baseForRel =
    options.inputs.length === 1 && statSync(options.inputs[0]!).isDirectory()
      ? options.inputs[0]!
      : commonDir(files);

  const reports: FileReport[] = new Array(files.length);
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= files.length) return;
      const path = files[i]!;
      const bytes = new Uint8Array(readFileSync(path));
      let structural: StructuralReport & { error?: string };
      try {
        structural = await validatePackageStructure(bytes);
      } catch (err) {
        structural = {
          strict: false,
          transitional: false,
          partCount: 0,
          xmlPartCount: 0,
          relCount: 0,
          counts: { error: 1, warning: 0, info: 0 },
          findings: [
            {
              severity: "error",
              rule: "harness/structural-crash",
              message: err instanceof Error ? err.message : String(err),
            },
          ],
          features: {},
          extensionNamespaces: [],
          namespaceClassCounts: {},
          error: err instanceof Error ? err.message : String(err),
        };
      }
      const neoxml = await scanWithNeoxml(bytes, path, {
        roundtrip: options.roundtrip,
      });
      reports[i] = {
        path,
        relPath: path.startsWith(baseForRel)
          ? path.slice(baseForRel.length).replace(/^[\\/]/, "")
          : basename(path),
        name: basename(path),
        ext: extname(path).toLowerCase(),
        bytes: bytes.byteLength,
        structural,
        neoxml,
      };
      done++;
      if (done % 10 === 0 || done === files.length) {
        console.error(`[conformance] scanned ${done}/${files.length}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency) }, () => worker()));

  // OpenXmlValidator: one batch invocation for all supported files.
  let validatorInfo: {
    available: boolean;
    blocker?: string;
    report?: ValidatorReport;
  } = { available: false, blocker: "disabled (--validator off)" };
  if (options.validator !== "off") {
    const validateFiles = files.filter((f) => VALIDATOR_EXTS.has(extname(f).toLowerCase()));
    if (validateFiles.length === 0) {
      validatorInfo = { available: false, blocker: "no supported files to validate" };
    } else {
      console.error(
        `[conformance] running OpenXmlValidator (${options.validatorFormat}) on ${validateFiles.length} file(s)`,
      );
      validatorInfo = await runOpenXmlValidator(validateFiles, {
        format: options.validatorFormat,
        rebuild: options.validator === "on" ? false : false,
      });
      if (!validatorInfo.available && options.validator === "on") {
        console.error(`[conformance] validator required but unavailable: ${validatorInfo.blocker}`);
        process.exit(1);
      }
    }
  }
  if (validatorInfo.report) {
    const byPath = new Map<string, ValidatorFileResult>();
    for (const file of validatorInfo.report.Files) {
      byPath.set(resolve(file.Path), file);
    }
    for (const report of reports) {
      const ext = report.ext;
      if (!VALIDATOR_EXTS.has(ext)) {
        report.validator = {
          skipped: `OpenXmlValidator helper does not map extension ${ext}`,
        };
        continue;
      }
      const result = byPath.get(resolve(report.path));
      if (result) report.validator = { result };
      else report.validator = { skipped: "no validator result returned" };
    }
  } else {
    for (const report of reports) {
      report.validator = { skipped: validatorInfo.blocker ?? "validator unavailable" };
    }
  }

  const summary = aggregate(reports, validatorInfo, options.roundtrip);
  interface FileExpectation {
    requiredModelElements?: number;
    requiredSceneNodes?: number;
    hiddenSlides?: number[];
    sceneHidden?: boolean[];
    gradientStopPositions?: number[];
    textAnchor?: string;
    lineSpacingPercent?: number;
    editOk?: boolean;
  }
  let expectations: Record<string, FileExpectation> = {};
  const expectationsPath = join(CONFORMANCE_DIR, "fixtures", "expectations.json");
  if (existsSync(expectationsPath)) {
    try {
      expectations = JSON.parse(readFileSync(expectationsPath, "utf8"));
    } catch (err) {
      console.error(
        `[conformance] could not parse expectations.json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const gateViolations: Array<{ file: string; kind: string; detail: string }> = [];
  for (const file of reports) {
    for (const finding of file.structural.findings) {
      if (finding.severity !== "error") continue;
      if (options.allowRules.has(finding.rule)) continue;
      gateViolations.push({
        file: file.relPath,
        kind: "structural",
        detail: finding.rule + (finding.part ? " @" + finding.part : "") + ": " + finding.message,
      });
    }
    const nx = file.neoxml;
    if (nx.kind === "presentation") {
      if (nx.openOk === false)
        gateViolations.push({
          file: file.relPath,
          kind: "neoxml-open",
          detail: nx.openError ?? "Presentation.open failed",
        });
      else if (nx.parseOk === false)
        gateViolations.push({
          file: file.relPath,
          kind: "neoxml-parse",
          detail: nx.parseError ?? "slides() failed",
        });
      else if (nx.sceneOk === false)
        gateViolations.push({
          file: file.relPath,
          kind: "neoxml-scene",
          detail: nx.sceneError ?? "buildAll() failed",
        });
    }
    const exp = expectations[file.name];
    if (exp) {
      const failExpect = (detail: string) =>
        gateViolations.push({ file: file.relPath, kind: "expectation", detail });
      if (
        exp.requiredModelElements !== undefined &&
        (nx.model?.elements ?? 0) < exp.requiredModelElements
      ) {
        failExpect(`model elements ${nx.model?.elements ?? 0} < ${exp.requiredModelElements}`);
      }
      if (exp.requiredSceneNodes !== undefined && (nx.scene?.nodes ?? 0) < exp.requiredSceneNodes) {
        failExpect(`scene nodes ${nx.scene?.nodes ?? 0} < ${exp.requiredSceneNodes}`);
      }
      if (
        exp.hiddenSlides !== undefined &&
        JSON.stringify(nx.hiddenSlides ?? []) !== JSON.stringify(exp.hiddenSlides)
      ) {
        failExpect(
          `hidden slides ${JSON.stringify(nx.hiddenSlides ?? [])} != ${JSON.stringify(exp.hiddenSlides)}`,
        );
      }
      if (
        exp.sceneHidden !== undefined &&
        JSON.stringify(nx.semantics?.sceneHidden ?? []) !== JSON.stringify(exp.sceneHidden)
      ) {
        failExpect(
          `scene hidden ${JSON.stringify(nx.semantics?.sceneHidden ?? [])} != ${JSON.stringify(exp.sceneHidden)}`,
        );
      }
      if (exp.gradientStopPositions !== undefined) {
        const actual = nx.semantics?.gradientStopPositions ?? [];
        const ok =
          actual.length === exp.gradientStopPositions.length &&
          exp.gradientStopPositions.every(
            (expected, i) => Math.abs((actual[i] ?? Number.NaN) - expected) < 1e-6,
          );
        if (!ok) {
          failExpect(
            `gradient stops ${JSON.stringify(actual)} != ${JSON.stringify(exp.gradientStopPositions)}`,
          );
        }
      }
      if (exp.textAnchor !== undefined && nx.semantics?.textAnchor !== exp.textAnchor) {
        failExpect(`text anchor ${String(nx.semantics?.textAnchor)} != ${exp.textAnchor}`);
      }
      if (exp.lineSpacingPercent !== undefined) {
        const actual = nx.semantics?.lineSpacingPercent;
        if (actual === undefined || Math.abs(actual - exp.lineSpacingPercent) > 1e-6) {
          failExpect(`line spacing ${String(actual)} != ${exp.lineSpacingPercent}`);
        }
      }
      if (exp.editOk === true && options.roundtrip) {
        const edit = nx.roundTrip?.edit;
        if (!edit?.attempted || edit.ok !== true) {
          failExpect(
            `edit smoke did not succeed (${edit?.error ?? edit?.skipped ?? "not attempted"})`,
          );
        }
      }
    }
    if (options.roundtrip) {
      const rt = nx.roundTrip;
      if (rt && !rt.rawSaveOk)
        gateViolations.push({
          file: file.relPath,
          kind: "roundtrip-save",
          detail: rt.rawSaveError ?? "save failed",
        });
      if (rt && rt.rawSaveOk && !rt.preserved)
        gateViolations.push({
          file: file.relPath,
          kind: "roundtrip-preserve",
          detail:
            "mismatches=" +
            (rt.mismatches ?? []).join(",") +
            " missing=" +
            (rt.missing ?? []).join(","),
        });
      if (rt?.edit?.attempted && rt.edit.ok === false) {
        const disallowed = (rt.edit.structuralFindings ?? []).filter(
          (f) => f.severity === "error" && !options.allowRules.has(f.rule),
        );
        if (rt.edit.error || rt.edit.untouchedPreserved === false || disallowed.length > 0) {
          gateViolations.push({
            file: file.relPath,
            kind: "roundtrip-edit",
            detail: [
              rt.edit.error,
              rt.edit.untouchedPreserved === false ? "untouched parts not preserved" : undefined,
              ...disallowed.map((f) => f.rule + ": " + f.message),
            ]
              .filter(Boolean)
              .join("; "),
          });
        }
      }
    }
  }
  const generatedAt = new Date().toISOString();
  const output = {
    generatedAt,
    label: options.label,
    harness: {
      command: "tools/conformance/run.ts",
      roundtrip: options.roundtrip,
      validatorMode: options.validator,
      validatorFormat: options.validatorFormat,
      runtime: { bun: Bun.version, platform: process.platform, arch: process.arch },
    },
    summary,
    gate: {
      checkRequested: options.check,
      allowRules: [...options.allowRules],
      violations: gateViolations,
    },
    validatorMeta: validatorInfo.report
      ? {
          validator: validatorInfo.report.Validator,
          package: validatorInfo.report.Package,
          packageVersion: validatorInfo.report.PackageVersion,
          fileFormatVersions: validatorInfo.report.FileFormatVersions,
          generatedAt: validatorInfo.report.GeneratedAt,
        }
      : null,
    files: reports,
  };

  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, JSON.stringify(output, null, 2));
  const md = renderMarkdown(output);
  if (options.md) {
    mkdirSync(dirname(options.md), { recursive: true });
    writeFileSync(options.md, md);
  }
  console.error(`[conformance] wrote ${options.out}${options.md ? ` and ${options.md}` : ""}`);
  if (options.check) {
    if (gateViolations.length > 0) {
      console.error("[conformance] gate FAILED with " + gateViolations.length + " violation(s)");
      for (const v of gateViolations.slice(0, 20)) {
        console.error("  - " + v.file + " [" + v.kind + "] " + v.detail);
      }
    } else {
      console.error("[conformance] gate PASSED");
    }
  }
  console.log(md);
  if (options.check && gateViolations.length > 0) process.exit(1);
}

function commonDir(paths: string[]): string {
  const dirs = paths.map((p) => dirname(p).split(/[\\/]/));
  const first = dirs[0] ?? [];
  let i = 0;
  while (i < first.length && dirs.every((d) => d[i] === first[i])) {
    i++;
  }
  return first.slice(0, i).join("/");
}

if (import.meta.main) {
  await main();
}
