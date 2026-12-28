using System.Text.Json;
using System.Text.Json.Serialization;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Validation;

// Dev-only Open XML SDK OpenXmlValidator wrapper for the conformance harness.
// Usage: NeoxmlConformanceValidator --out <report.json> [--format Office2019]
//        [--max-errors 100] [--max-groups 40] <file> [file...]
// Prints nothing to stdout except progress lines starting with "validator:".
// Writes a JSON report to --out (and echoes it to stdout when --out is "-").

var files = new List<string>();
string? outPath = null;
var formatArg = "Office2019";
var maxErrors = 100;
var maxGroups = 40;

for (var i = 0; i < args.Length; i++)
{
    switch (args[i])
    {
        case "--out":
            outPath = args[++i];
            break;
        case "--format":
            formatArg = args[++i];
            break;
        case "--max-errors":
            maxErrors = int.Parse(args[++i]);
            break;
        case "--max-groups":
            maxGroups = int.Parse(args[++i]);
            break;
        default:
            files.Add(args[i]);
            break;
    }
}

if (files.Count == 0 || string.IsNullOrEmpty(outPath))
{
    Console.Error.WriteLine("usage: NeoxmlConformanceValidator --out <report.json> [--format Office2019] [--max-errors N] [--max-groups N] <file>...");
    return 2;
}

if (!Enum.TryParse<FileFormatVersions>(formatArg, true, out var format))
{
    Console.Error.WriteLine($"unknown --format '{formatArg}' (expected Office2007, Office2010, Office2013, Office2016, Office2019, Microsoft365)");
    return 2;
}

var results = new List<FileValidationResult>();
foreach (var file in files)
{
    results.Add(ValidateFile(file, format, formatArg, maxErrors, maxGroups));
}

var payload = new ValidatorReport
{
    Validator = "DocumentFormat.OpenXml.OpenXmlValidator",
    Package = "DocumentFormat.OpenXml",
    PackageVersion = typeof(OpenXmlValidator).Assembly.GetName().Version?.ToString() ?? "unknown",
    FileFormatVersions = format.ToString(),
    FormatArgument = formatArg,
    GeneratedAt = DateTimeOffset.UtcNow.ToString("O"),
    Files = results,
};

var options = new JsonSerializerOptions
{
    WriteIndented = true,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
};
var json = JsonSerializer.Serialize(payload, options);
if (outPath == "-")
{
    Console.WriteLine(json);
}
else
{
    File.WriteAllText(outPath, json);
    Console.WriteLine($"validator: wrote {outPath} ({results.Count} files)");
}
return 0;

static FileValidationResult ValidateFile(string file, FileFormatVersions format, string formatArg, int maxErrors, int maxGroups)
{
    var result = new FileValidationResult { Path = Path.GetFullPath(file) };
    try
    {
        var bytes = File.ReadAllBytes(file);
        result.Bytes = bytes.Length;
        using var stream = new MemoryStream(bytes, writable: false);
        using OpenXmlPackage? package = OpenByExtension(file, stream);
        if (package is null)
        {
            result.OpenError = "unrecognized package type (expected .pptx/.pptm/.ppsx/.ppsm/.potx/.potm/.docx/.xlsx/...)";
            return result;
        }
        result.DocumentType = package.GetType().Name;
        var validator = new OpenXmlValidator(format);
        var errors = validator.Validate(package).ToList();
        result.ErrorCount = errors.Count;
        result.SchemaErrors = errors.Count(e => e.ErrorType == ValidationErrorType.Schema);
        result.SemanticErrors = errors.Count(e => e.ErrorType == ValidationErrorType.Semantic);
        result.PackageErrors = errors.Count(e => e.ErrorType == ValidationErrorType.Package);
        result.MarkupCompatibilityErrors = errors.Count(e => e.ErrorType == ValidationErrorType.MarkupCompatibility);

        var byPart = new SortedDictionary<string, int>(StringComparer.Ordinal);
        var byId = new SortedDictionary<string, int>(StringComparer.Ordinal);
        var byType = new SortedDictionary<string, int>(StringComparer.Ordinal);
        var groups = new Dictionary<string, GroupInfo>(StringComparer.Ordinal);
        foreach (var error in errors)
        {
            var partUri = error.Part?.Uri?.ToString() ?? "(package)";
            var id = error.Id ?? "(no-id)";
            var type = error.ErrorType.ToString();
            var description = error.Description;
            var xpath = error.Path?.XPath;
            byPart[partUri] = byPart.TryGetValue(partUri, out var pc) ? pc + 1 : 1;
            byId[id] = byId.TryGetValue(id, out var ic) ? ic + 1 : 1;
            byType[type] = byType.TryGetValue(type, out var tc) ? tc + 1 : 1;

            var firstLine = description;
            var nl = description.IndexOf('\n');
            if (nl >= 0) firstLine = description.Substring(0, nl);
            var key = id + "|" + firstLine + "|" + partUri;
            if (groups.TryGetValue(key, out var group))
            {
                group.Count++;
            }
            else
            {
                groups[key] = new GroupInfo
                {
                    Id = id,
                    ErrorType = type,
                    Part = partUri,
                    Description = firstLine,
                    XPath = xpath,
                    Count = 1,
                };
            }
        }
        result.ByPart = byPart;
        result.ById = byId;
        result.ByErrorType = byType;
        result.Groups = groups.Values
            .OrderByDescending(g => g.Count)
            .ThenBy(g => g.Part, StringComparer.Ordinal)
            .ThenBy(g => g.Id, StringComparer.Ordinal)
            .Take(maxGroups)
            .ToList();
        result.Errors = errors.Take(maxErrors).Select(e => new ErrorSample
        {
            Id = e.Id,
            ErrorType = e.ErrorType.ToString(),
            Part = e.Part?.Uri?.ToString() ?? "(package)",
            XPath = e.Path?.XPath,
            Description = e.Description,
        }).ToList();
    }
    catch (Exception ex)
    {
        result.OpenError = ex.GetType().Name + ": " + ex.Message;
    }
    return result;
}

static OpenXmlPackage? OpenByExtension(string file, Stream stream)
{
    var ext = Path.GetExtension(file).ToLowerInvariant();
    return ext switch
    {
        ".pptx" or ".pptm" or ".ppsx" or ".ppsm" or ".potx" or ".potm" or ".thmx" => PresentationDocument.Open(stream, false),
        ".docx" or ".docm" or ".dotx" or ".dotm" => WordprocessingDocument.Open(stream, false),
        ".xlsx" or ".xlsm" or ".xltx" or ".xltm" => SpreadsheetDocument.Open(stream, false),
        _ => null,
    };
}

sealed class ValidatorReport
{
    public string Validator { get; set; } = "";
    public string Package { get; set; } = "";
    public string PackageVersion { get; set; } = "";
    public string FileFormatVersions { get; set; } = "";
    public string FormatArgument { get; set; } = "";
    public string GeneratedAt { get; set; } = "";
    public List<FileValidationResult> Files { get; set; } = new();
}

sealed class FileValidationResult
{
    public string Path { get; set; } = "";
    public long Bytes { get; set; }
    public string? DocumentType { get; set; }
    public string? OpenError { get; set; }
    public int ErrorCount { get; set; }
    public int SchemaErrors { get; set; }
    public int SemanticErrors { get; set; }
    public int PackageErrors { get; set; }
    public int MarkupCompatibilityErrors { get; set; }
    public SortedDictionary<string, int>? ByPart { get; set; }
    public SortedDictionary<string, int>? ById { get; set; }
    public SortedDictionary<string, int>? ByErrorType { get; set; }
    public List<GroupInfo>? Groups { get; set; }
    public List<ErrorSample>? Errors { get; set; }
}

sealed class GroupInfo
{
    public string Id { get; set; } = "";
    public string ErrorType { get; set; } = "";
    public string Part { get; set; } = "";
    public string Description { get; set; } = "";
    public string? XPath { get; set; }
    public int Count { get; set; }
}

sealed class ErrorSample
{
    public string? Id { get; set; }
    public string ErrorType { get; set; } = "";
    public string Part { get; set; } = "";
    public string? XPath { get; set; }
    public string Description { get; set; } = "";
}
