import { ZipFile } from 'yazl';

/*
 * A workbook as an .xlsx file (Office Open XML, ECMA-376): a ZIP of a few XML parts, made with yazl. A text is always written
 * as text (an inline string in a cell formatted as Text), never read as a number, a date or a formula, also when the cell is
 * edited later: leading zeros stay, and nothing a student typed runs as a formula. A number is written as a number. No cell
 * is ever a formula.
 */

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/* How a cell looks: plain, bold (a label), or a column heading (bold on a shaded background). */
export type XlsxStyle = 'plain' | 'bold' | 'heading';
export interface XlsxCell {
  value: string | number | null;
  style?: XlsxStyle;
}
/* null = an empty cell. */
export type XlsxValue = string | number | null | XlsxCell;

export interface XlsxSheet {
  /* At most 31 characters, without : \ / ? * [ ] (Excel's rule); unique in the workbook. */
  name: string;
  rows: XlsxValue[][];
  /* Rows kept in view while scrolling (e.g. 1 = the heading row). */
  freezeRows?: number;
}

/* The most characters a cell holds. */
const CELL_MAX = 32_767;
/* The cell formats of styles.xml: numbers in General, texts in Text (@). */
const NUMBER_STYLE: Record<XlsxStyle, number> = { plain: 0, bold: 1, heading: 1 };
const TEXT_STYLE: Record<XlsxStyle, number> = { plain: 2, bold: 3, heading: 4 };

/* What XML 1.0 can hold: no control characters (but tab, line feed, carriage return), no lone surrogates, no U+FFFE / U+FFFF. */
function storable(text: string): string {
  let out = '';
  for (const ch of text.length > CELL_MAX ? text.slice(0, CELL_MAX) : text) {
    const c = ch.codePointAt(0) ?? 0;
    const control = c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d;
    const loneSurrogate = c >= 0xd800 && c <= 0xdfff;
    if (!control && !loneSurrogate && c !== 0xfffe && c !== 0xffff) out += ch;
  }
  return out;
}

const escapeXml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/* A column's letters: 0 → A, 25 → Z, 26 → AA. */
export function columnName(index: number): string {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

const cellOf = (v: XlsxValue): XlsxCell => (v !== null && typeof v === 'object' ? v : { value: v });

function cellXml(ref: string, cell: XlsxCell): string {
  const style = cell.style ?? 'plain';
  if (typeof cell.value === 'number' && Number.isFinite(cell.value)) {
    const s = NUMBER_STYLE[style];
    return `<c r="${ref}"${s ? ` s="${s}"` : ''}><v>${cell.value}</v></c>`;
  }
  const text = storable(String(cell.value));
  return `<c r="${ref}" s="${TEXT_STYLE[style]}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

/* A column as wide as its longest line (within limits), in characters. */
function widths(rows: XlsxValue[][]): number[] {
  const out: number[] = [];
  rows.forEach((row) =>
    row.forEach((v, i) => {
      const value = cellOf(v).value;
      if (value === null || value === undefined) return;
      const longest = Math.max(
        ...String(value)
          .split('\n')
          .map((line) => [...line].length),
      );
      out[i] = Math.max(out[i] ?? 8, Math.min(60, longest + 2));
    }),
  );
  /* Not out.map: it would skip a column without any value. */
  return Array.from({ length: out.length }, (_, i) => out[i] ?? 8);
}

function sheetXml(sheet: XlsxSheet): string {
  const lines: string[] = [];
  let lastColumn = 0;
  sheet.rows.forEach((row, r) => {
    const cells = row
      .map((v, c) => ({ c, cell: cellOf(v) }))
      .filter(({ cell }) => cell.value !== null && cell.value !== undefined)
      .map(({ c, cell }) => {
        lastColumn = Math.max(lastColumn, c);
        return cellXml(`${columnName(c)}${r + 1}`, cell);
      });
    if (cells.length) lines.push(`<row r="${r + 1}">${cells.join('')}</row>`);
  });
  const range = `A1:${columnName(lastColumn)}${Math.max(sheet.rows.length, 1)}`;
  const cols = widths(sheet.rows)
    .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
    .join('');
  const frozen = sheet.freezeRows
    ? `<pane ySplit="${sheet.freezeRows}" topLeftCell="A${sheet.freezeRows + 1}" activePane="bottomLeft" state="frozen"/>` +
      `<selection pane="bottomLeft"/>`
    : '';
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<dimension ref="${range}"/>` +
    `<sheetViews><sheetView workbookViewId="0">${frozen}</sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/>` +
    (cols ? `<cols>${cols}</cols>` : '') +
    `<sheetData>${lines.join('')}</sheetData>` +
    `<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>` +
    /* Identifiers are text on purpose (leading zeros): no green "number stored as text" marks. */
    `<ignoredErrors><ignoredError sqref="${range}" numberStoredAsText="1"/></ignoredErrors>` +
    `</worksheet>`
  );
}

const STYLES =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  `<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font>` +
  `<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>` +
  `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>` +
  `<fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF6"/><bgColor indexed="64"/></patternFill></fill></fills>` +
  `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="5">` +
  /* 0 number, 1 bold number, 2 text, 3 bold text, 4 heading text (49 = the Text format, @). */
  `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
  `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
  `<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `<xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>` +
  `<xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>` +
  `</cellXfs>` +
  `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
  `</styleSheet>`;

const sheetName = (name: string, i: number) =>
  name
    .replace(/[:\\/?*[\]]/g, ' ')
    .trim()
    .slice(0, 31) || `Sheet${i + 1}`;

const XML_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const SHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';

/* The .xlsx file of these sheets, in this order. */
export function xlsx(...sheets: XlsxSheet[]): Promise<Buffer> {
  const list = sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }];
  const parts: [string, string][] = [
    [
      '[Content_Types].xml',
      XML_HEAD +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        list.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${SHEET_TYPE}"/>`).join('') +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `</Types>`,
    ],
    [
      '_rels/.rels',
      XML_HEAD +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
    ],
    [
      'xl/workbook.xml',
      XML_HEAD +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}">` +
        `<sheets>${list
          .map((s, i) => `<sheet name="${escapeXml(sheetName(s.name, i))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
          .join('')}</sheets>` +
        `</workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      XML_HEAD +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        list
          .map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
          .join('') +
        `<Relationship Id="rId${list.length + 1}" Type="${REL}/styles" Target="styles.xml"/>` +
        `</Relationships>`,
    ],
    ['xl/styles.xml', STYLES],
    ...list.map((s, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)]),
  ];
  const zip = new ZipFile();
  for (const [name, xml] of parts) zip.addBuffer(Buffer.from(xml, 'utf8'), name);
  zip.end();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (c: Buffer) => chunks.push(c));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
  });
}
