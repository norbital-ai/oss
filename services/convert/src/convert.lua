-- pandoc Lua filter run on every conversion: fixes what pandoc's writers leave to the caller.

-- Typst: Noto Sans CJK SC (the image's one CJK family) after the body font, so mixed English and Chinese typesets;
-- a document's own `mainfont` still wins. A table longer than the rest of the page breaks across pages instead of
-- jumping whole to the next one. `landscape` (set by the server) flips the page. All go in with the document's own
-- header-includes rather than over them.
local TEXT_WIDTH = { a4 = { 415, 662 }, a3 = { 662, 1010 }, ['us-letter'] = { 432, 612 } } -- pt, upright and landscape
local width = TEXT_WIDTH.a4[1]
local function Meta(meta)
  if FORMAT ~= 'typst' then return end
  local paper = TEXT_WIDTH[tostring(PANDOC_WRITER_OPTIONS.variables.papersize or 'a4')] or TEXT_WIDTH.a4
  width = paper[meta.landscape and 2 or 1]
  local header = meta['header-includes']
  header = header == nil and pandoc.List{} or pandoc.utils.type(header) == 'List' and header or pandoc.List{header}
  header:insert(1, pandoc.RawBlock('typst', [[#set text(font: ("Libertinus Serif", "Noto Sans CJK SC"))
#show figure.where(kind: table): set block(breakable: true)
#show table: it => {
  set align(left)
  set par(justify: false)
  it
}]]))
  if meta.landscape then header:insert(pandoc.RawBlock('typst', '#set page(flipped: true)')) end
  meta.landscape = nil
  meta['header-includes'] = header
  return meta
end

-- Typst: a table cell is written as `[...]` markup without pandoc's line-start escaping, so a cell reading "- x",
-- "+ 2", "1. x", "= x" or "/ x" became a list, heading or term. Escape the marker.
local function escape(blocks)
  for _, block in ipairs(blocks) do
    local first, second = block.content and block.content[1], block.content and block.content[2]
    if first and first.t == 'Str' and (second == nil or second.t == 'Space' or second.t == 'SoftBreak') then
      local marker = first.text:match('^[-+=/]$') and '\\' .. first.text or first.text:match('^%d+%.$') and first.text:sub(1, -2) .. '\\.'
      if marker then block.content[1] = pandoc.RawInline('typst', marker) end
    end
  end
end

-- Typst does not break a UUID or timestamp after a hyphen followed by a digit (UAX #14), so a long identifier ran over
-- its neighbouring cell or the page edge. It may break after `-_.:/`, only before an alphanumeric, so the call written
-- there never swallows a following `(`. An amount stays whole: neither its sign nor its decimal point is a break.
local function parts(text)
  local list, from = {}, 1
  for at in text:gmatch('()[%-%_%.:/]%w') do
    local mark, before = text:sub(at, at), text:sub(at - 1, at - 1)
    local amount = mark == '-' and not before:match('%w') or mark == '.' and before:match('%d') and text:match('^%d', at + 1)
    if not amount then
      list[#list + 1] = text:sub(from, at)
      from = at + 1
    end
  end
  list[#list + 1] = text:sub(from)
  return list
end
-- Plain-text identifiers too; ordinary words (under 16 bytes) keep their own line breaking.
local function words(str) return #str.text >= 16 and parts(str.text) or { str.text } end

-- Layout-only zero-width spacing lets those wrap without putting invisible characters into copied PDF text.
local BREAK = '#text(spacing: 0pt, " ")'
local function breakable(list, make)
  local inlines = pandoc.Inlines{}
  for index, part in ipairs(list) do
    if index > 1 then inlines:insert(pandoc.RawInline('typst', BREAK)) end
    inlines:insert(make(part))
  end
  return inlines
end

-- About how wide a cell is, in em: all of it on one line, and the longest piece that cannot break. Chinese breaks
-- between any two characters, except that a bracket or a stop stays with what it belongs to. Typst leaves a quarter em
-- between Chinese and a letter or digit. Nothing for a cell whose picture, formula or inner table has a width of its own.
local OPENS, STOPS = {}, {}
for _, code in utf8.codes('（《「『【〈“‘') do OPENS[code] = true end
for _, code in utf8.codes('）》」』】〉”’，。、；：？！％') do STOPS[code] = true end
local function measure(blocks)
  local line, piece, natural, longest, held, last, unknown = 0, 0, 0, 0, false, nil, false
  local function own() unknown = true end
  local function cut() longest = math.max(longest, piece); piece = 0; held = false end
  local function feed(list)
    for index, part in ipairs(list) do
      if index > 1 then cut() end
      for _, code in utf8.codes(part) do
        local wide = code >= 0x2E80
        local em = wide and 1 or code >= 65 and code <= 90 and 0.7 or (code == 44 or code == 46) and 0.26 or 0.53
        local chinese = wide and not OPENS[code] and not STOPS[code]
        local script = chinese and 'chinese' or code < 128 and string.char(code):match('%w') and 'latin' or nil
        if script and last and script ~= last then line = line + 0.25; piece = piece + 0.25 end
        last = script
        if chinese then
          if not held then cut() end
          piece = piece + em
          longest = math.max(longest, piece)
          held = false
          line = line + em
          natural = math.max(natural, line)
          piece = 0
        else
          if OPENS[code] then cut() end
          held = OPENS[code] or false
          piece = piece + em
          line = line + em
        end
      end
    end
    natural = math.max(natural, line)
  end
  for _, block in ipairs(blocks) do
    pandoc.Blocks{ block }:walk({
      Str = function(str) feed(words(str)) end,
      Code = function(code) feed(parts(code.text)) end,
      Space = function() cut(); last = nil; line = line + 0.25 end,
      SoftBreak = function() cut(); last = nil; line = line + 0.25 end,
      LineBreak = function() cut(); last = nil; line = 0 end,
      Image = own,
      Math = own,
      Table = own
    })
    cut()
    line = 0
  end
  if not unknown then return natural, longest end
end

-- Typst fits each column of a table that fits the page to what it holds. In one that does not it gives the columns equal
-- shares, so a name stood in a sliver and an amount ran into the next. That one gets its widths here, as a browser
-- would: what cannot break first, the rest by how much each column holds, in smaller text (never under three quarters).
local EM, INSET, NARROW_INSET = 11, 12, 8 -- pt; the insets are both sides of a cell
local function fit(tbl, all)
  for _, spec in ipairs(tbl.colspecs) do spec[2] = nil end
  local natural, least, count = {}, {}, #tbl.colspecs
  for index = 1, count do natural[index], least[index] = 0, 0 end
  local below = {}
  for _, row in ipairs(all) do
    local at = 1
    for _, cell in ipairs(row.cells) do
      while (below[at] or 0) > 0 do below[at] = below[at] - 1; at = at + 1 end
      if cell.col_span == 1 and at <= count then
        local whole, longest = measure(cell.contents)
        if not whole then return tbl end
        natural[at], least[at] = math.max(natural[at], whole), math.max(least[at], longest)
      end
      for _ = 1, cell.col_span do below[at] = cell.row_span - 1; at = at + 1 end
    end
    while at <= count do below[at] = math.max(0, (below[at] or 0) - 1); at = at + 1 end
  end
  local function sum(list) local total = 0; for _, value in ipairs(list) do total = total + value end; return total end
  if sum(natural) * EM + count * INSET <= width then return tbl end

  local inside = width - count * NARROW_INSET
  local scale = math.max(0.75, math.min(1, inside / (sum(natural) * EM)))
  local room = inside / (EM * scale)
  -- a short heading or the first characters of a name stay together where there is room for it
  local roomy = {}
  for index = 1, count do roomy[index] = math.max(least[index], math.min(natural[index], 5)) end
  if sum(roomy) <= room then least = roomy end
  local over, spare = sum(natural) - sum(least), room - sum(least)
  for index, spec in ipairs(tbl.colspecs) do
    local own = spare < 0 and least[index] * room / sum(least)
      or least[index] + (over > 0 and math.min(spare, over) * (natural[index] - least[index]) / over or 0)
    spec[2] = (own * EM * scale + NARROW_INSET) / width
  end
  return {
    pandoc.RawBlock('typst', string.format('#[\n#set text(size: %.3fem)\n#set table(inset: (x: %dpt, y: 5pt))', scale, NARROW_INSET // 2)),
    tbl,
    pandoc.RawBlock('typst', ']')
  }
end

local function Table(tbl)
  if FORMAT ~= 'typst' then return end
  local all = pandoc.List{}
  all:extend(tbl.head.rows)
  for _, body in ipairs(tbl.bodies) do all:extend(body.head); all:extend(body.body) end
  all:extend(tbl.foot.rows)
  local fitted = fit(tbl, all)
  local function rows(list)
    for _, row in ipairs(list) do
      for _, cell in ipairs(row.cells) do
        escape(cell.contents)
        cell.contents = cell.contents:walk({
          Code = function(code)
            return breakable(parts(code.text), function(part) return pandoc.Code(part, code.attr) end)
          end,
          Str = function(str) return breakable(words(str), pandoc.Str) end
        })
      end
    end
  end
  rows(tbl.head.rows)
  for _, body in ipairs(tbl.bodies) do rows(body.head); rows(body.body) end
  rows(tbl.foot.rows)
  return fitted
end

-- Office formats: the image's source doubles as its description, so a data URI (a logo) became the whole base64
-- string there. Store it under a short content-hash name instead.
local function Image(img)
  if not (FORMAT:match('docx') or FORMAT:match('pptx') or FORMAT:match('odt')) or not img.src:match('^data:') then return end
  local mime, bytes = pandoc.mediabag.fetch(img.src)
  local name = pandoc.utils.sha1(bytes) .. '.' .. (mime:match('^image/(%w+)') or 'bin')
  pandoc.mediabag.insert(name, mime, bytes)
  img.src = name
  return img
end

-- `Meta` first: how wide the page is decides how a table is laid out.
return { { Meta = Meta }, { Table = Table, Image = Image } }
