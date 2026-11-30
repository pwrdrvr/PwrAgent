export type FileLocationSuffix = {
  path: string;
  line?: number;
  endLine?: number;
  column?: number;
};

type ParsedLocationResult = FileLocationSuffix & {
  invalid?: boolean;
};

function parsePositiveSafeInt(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function parseLocationSuffixInternal(input: string): ParsedLocationResult {
  // GitHub / editor fragment ranges: `#L123`, `#L123-L145`, `#L123-145`, `#L123C4`, `#L123C4-L145C8`
  const hashMatch = /#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(input);
  if (hashMatch) {
    const startLine = parsePositiveSafeInt(hashMatch[1]);
    const column = hashMatch[2] !== undefined ? parsePositiveSafeInt(hashMatch[2]) : undefined;
    const rawEndLine = hashMatch[3] !== undefined ? parsePositiveSafeInt(hashMatch[3]) : undefined;
    if (
      startLine === undefined
      || (hashMatch[2] !== undefined && column === undefined)
      || (hashMatch[3] !== undefined && rawEndLine === undefined)
    ) {
      return { path: input, invalid: true };
    }
    const line = rawEndLine !== undefined ? Math.min(startLine, rawEndLine) : startLine;
    const endLine = rawEndLine !== undefined && rawEndLine !== startLine
      ? Math.max(startLine, rawEndLine)
      : undefined;
    return {
      path: input.slice(0, hashMatch.index),
      line,
      ...(endLine !== undefined ? { endLine } : {}),
      ...(column !== undefined && rawEndLine === undefined ? { column } : {}),
    };
  }

  // Colon range: `:123-145`
  const colonRangeMatch = /:(\d+)-(\d+)$/.exec(input);
  if (colonRangeMatch) {
    const startLine = parsePositiveSafeInt(colonRangeMatch[1]);
    const rawEndLine = parsePositiveSafeInt(colonRangeMatch[2]);
    if (startLine === undefined || rawEndLine === undefined) {
      return { path: input, invalid: true };
    }
    const line = Math.min(startLine, rawEndLine);
    const endLine = rawEndLine !== startLine ? Math.max(startLine, rawEndLine) : undefined;
    return {
      path: input.slice(0, colonRangeMatch.index),
      line,
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }

  // Colon line / line:column: `:123`, `:123:4`
  const colonMatch = /:(\d+)(?::(\d+))?$/.exec(input);
  if (colonMatch) {
    const line = parsePositiveSafeInt(colonMatch[1]);
    const column = colonMatch[2] !== undefined ? parsePositiveSafeInt(colonMatch[2]) : undefined;
    if (line === undefined || (colonMatch[2] !== undefined && column === undefined)) {
      return { path: input, invalid: true };
    }
    return {
      path: input.slice(0, colonMatch.index),
      line,
      ...(column !== undefined ? { column } : {}),
    };
  }

  return { path: input };
}

/**
 * Splits a trailing `#L123`, `#L123-L145`, `:123-145`, or `:123:4` location
 * suffix from a file path. Invalid suffixes leave the input path intact.
 */
export function splitFileLineSuffix(filePath: string): FileLocationSuffix {
  const parsed = parseLocationSuffixInternal(filePath);
  if (parsed.invalid) {
    return { path: filePath };
  }
  return {
    path: parsed.path,
    ...(parsed.line !== undefined ? { line: parsed.line } : {}),
    ...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
    ...(parsed.column !== undefined ? { column: parsed.column } : {}),
  };
}

/** Conservative candidate detection; existence is always checked by the owner. */
export function transcriptFileReference(reference: string): FileLocationSuffix | undefined {
  if (!reference || reference.length > 4096 || reference !== reference.trim()
    || /[\n\r\0<>"|?*`$]/.test(reference)) return undefined;
  const parsed = parseLocationSuffixInternal(reference);
  if (parsed.invalid) return undefined;
  const filePath = parsed.path;
  // Exclude URLs, commands, expressions, and bare identifiers such as PATH.
  if (/^[a-z][a-z\d+.-]*:/i.test(filePath) && !/^[a-z]:[\\/]/i.test(filePath)) return undefined;
  if (/[;=(){}]/.test(filePath)) return undefined;
  const name = filePath.split(/[\\/]/).at(-1) ?? "";
  if (!name || name === "." || name === "..") return undefined;
  if (!/[\\/]/.test(filePath)
    && !/^[\w .%#+-]+\.[a-z\d_-]+$/i.test(name)
    && !/^(?:README|LICENSE|NOTICE|Dockerfile|Containerfile|Makefile|GNUmakefile|Gemfile|Rakefile|Justfile|Procfile|Vagrantfile|\.gitignore|\.gitattributes|\.editorconfig|\.dockerignore)$/i.test(name)) return undefined;
  return {
    path: filePath,
    ...(parsed.line !== undefined ? { line: parsed.line } : {}),
    ...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
    ...(parsed.column !== undefined ? { column: parsed.column } : {}),
  };
}
