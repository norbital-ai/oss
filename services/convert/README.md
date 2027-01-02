# Norbital Convert

Markdown or HTML to **pdf, docx, pptx, odt, epub or html** over HTTP, and any supported file to **clean HTML or typed
JSON plus its images** (ingest), and **ffmpeg on pictures, video and sound** (transform). One Docker image: pandoc writes every format,
Typst typesets the PDFs, and a Bun 1.5 server puts API keys and a durable job queue in front. A Fuselage host binds it as
its converter (`document_converter`, `document_ingester` and `file_transformer` in `@norbital-ai/host-api`), which is what
`ctx.convert.document`, `ctx.convert.ingest` and the workspace agent's file tools (`read_file`, `convert`, `ffmpeg`) call.

```bash
image=ghcr.io/norbital-ai/convert:latest
docker pull "$image"
docker run --rm --user 1000:1000 --read-only --tmpfs /tmp:mode=1777 -e HOME=/tmp \
  -v convert-packages:/packages --entrypoint /bin/sh "$image" /opt/system-graph.sh
docker run -d -p 8090:8080 --security-opt seccomp=seccomp.json -e CONVERT_API_KEYS=my-key \
  -v convert-data:/var/lib/convert -v convert-packages:/packages:ro "$image"
```

`seccomp.json`, in this directory, is Docker's default profile plus `clone` and `unshare`. Every engine runs in namespaces of
its own (below), so without it a conversion fails, and so does a read that starts one. `compose.yml` sets it too.

Run the installer with the runtime's image before first start and after an image upgrade. It installs the locked
production dependencies once per image graph, hard-linked from Bun's cache in the `convert-packages` volume.
Compose runs the same installer before starting its replicas. Norbital hosts mount their shared package store in its place.

## API

Every route except `/healthz` takes one of two credentials, and a caller sees only the jobs it submitted:

- **An API key**, `Authorization: Bearer <key>` (`CONVERT_API_KEYS`): a shared secret sent with every request.
- **A signed request** (`CONVERT_CLIENT_KEYS`), for callers that should hold nothing the server could reuse:
  `Authorization: ML-DSA-65 <unix ms>.<nonce>.<signature>`. The signature (base64url; ML-DSA-65, a post-quantum
  signature) is over six lines joined by `\n`: `convert`, the method, the path with its query, the time, the nonce
  (16 to 64 characters of `A-Z a-z 0-9 _ -`) and the body's SHA-256 in hex, which is also sent as `x-body-sha256`
  (required with a JSON body, empty without a body). The server lists public keys only; a request more than a minute
  old, or one sent a second time, answers `401`, and a body that is not the one signed answers `400`.
  `docker run --rm ghcr.io/norbital-ai/convert bun --aot-program-file /app/build/server.aot keygen` prints a new key: the seed stays with the
  client, the public key goes in `CONVERT_CLIENT_KEYS`. A server started with client keys alone answers no API key.

**One call.** `POST /v1/convert` queues the job and answers with a Server-Sent Events stream: `event: job` on every
state change (`queued` → `running` → `succeeded` | `failed`), then `event: result` with `{ mime, to, bytes }` (base64)
once it succeeds. To the caller a conversion is one awaited request; the work still runs on the queue, so whichever
replica is free converts it. If the stream drops, the job carries on: resume with `GET /v1/jobs/:id/events?result`
(the id is in the first event).

| Route                      |                                                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/convert`         | `{ from: 'markdown' \| 'html' \| 'layout-html', to, source, page?, landscape?, reference? }` → the event stream above                                                           |
| `POST /v1/convert/preview` | the same body with `to: 'pdf'` → the PDF's bytes (at most 8 MiB, `Cache-Control: private, no-store`). It needs a free slot and an empty queue (else `429`), and stores nothing. |
| `POST /v1/jobs`            | the same body → `202` job, for callers that watch or fetch later                                                                                                                |
| `GET /v1/jobs/:id`         | the job: `{ id, state, to, error, created, updated, cpuMs }`                                                                                                                    |
| `GET /v1/jobs/:id/events`  | the job's events, closed once it settles; `?result` streams the result too                                                                                                      |
| `GET /v1/jobs/:id/result`  | the converted bytes (`409` until it succeeded)                                                                                                                                  |
| `POST /v1/ingest`          | `{ name, mime, bytes, options? }` (base64), a file of up to 15 MiB → the event stream; `event: result` is the ingest below                                                      |
| `POST /v1/ingest/raw`      | `?name&mime&options&sha256&lane`, the file itself as the body → `202` job, for a file of any size (Limits, below)                                                               |
| `GET /v1/kept/:sha256`     | `200` while that file is still held, `404` when it must be sent again                                                                                                           |
| `PUT /v1/kept/:sha256`     | the file itself as the body → `201`: held for the transforms that name it                                                                                                       |
| `POST /v1/transform`       | `?lane`, `{ files: [{ name, mime, sha256 }], ffmpeg: string[] }` or `{ files: [one], to: 'pdf' }` → the event stream; `event: result` is the transform below                    |
| `GET /healthz`             | `{ ok, queued, running }`; `503` while the replica drains                                                                                                                       |

`POST /v1/jobs` also takes `{ op: 'ingest', name, mime, bytes }` (`202`; the result route answers the ingest as JSON).
`cpuMs` is the processor time the job used, a failed one's included; a preview answers it in the `x-cpu-ms` header.
Job reads, including the events endpoint, return `404` if the job is missing or belongs to another key.

## Transform

Files made of files the caller sent first (`PUT /v1/kept/:sha256`, held for an hour past their last use, by caller; a
transform that names one no longer held answers `404`). `event: result` is `{ files: [{ name, bytes }], log }`, base64.

- **`ffmpeg`**: its own arguments, up to 200, with a file's `name` after each `-i` and plain output names, such as
  `["-i", "photo", "-vf", "transpose=1", "turned.jpg"]`. Every file it writes is answered, up to 100 and 64 MiB in all;
  asked to write none, it answers `log`: `-i photo` alone describes the file, and `-f null -` tells what a filter
  measured. A run that fails answers ffmpeg's own words, or the limit it passed (Limits, below).
- **`to: 'pdf'`**: a Word, PowerPoint, Excel or OpenDocument file printed by LibreOffice.

The arguments are a stranger's, so ffmpeg runs under a lock (`src/confined.ts`): no network (its own namespace), no file but
the ones given, the installed programs and its own empty directory (Landlock), no environment, and the decoders listed in
`src/opens.ts`. An option or a filter that opens a file, an address or a log of its own, or lifts a limit, is refused by
name: `-report`, `-progress`, `-attach`, `-max_alloc`; `movie`, `subtitles`, `lut3d`, `metadata`, `psnr`, `ssim` and their
like (`src/transform.ts`). The engines of a conversion and of an ingest (pandoc, LibreOffice, MuPDF, Poppler, office_oxide)
run under the same lock. It needs `seccomp.json` and Linux 5.13 or later.

## Ingest

The `event: result` of an ingest (and `GET /v1/jobs/:id/result`) is one of two shapes, by input type, each with the
job's own `meta` beside the parse:

```ts
type Image = { name: string; mime: string; bytes: string }; // base64; `name` is what the html or json references
type Meta = {
	usage?: { calls: string[]; model: string; input: number; output: number; cost: number }; // audio only
	stats: { pages: number | null; bytes: number; cpuMs: number; wallMs: number }; // pages: PDF pages, slides or sheets
};
type Ingest =
	| { kind: 'document'; html: string; images: Image[]; meta: Meta } // pdf doc docx ppt pptx odt odp rtf html txt md, images, audio, zip tar tgz
	| { kind: 'data'; json: unknown; images: Image[]; meta: Meta }; // xlsx xls ods csv tsv json
```

**Documents.** The HTML holds only `h1-6 p ul ol li table thead tbody tr th td(colspan rowspan) pre code br strong em
time img(src alt) section(data-page|data-slide|data-speaker data-start data-end)`, one block element per line: a leaf on
one line, a container (`table`, `section`, a cell holding more than one paragraph) from its opening line to its closing
one. A PDF page or a slide is a `<section data-page="n">` / `<section data-slide="n">`; outline and tables are the
HTML's own headings and tables.

**Data.** Hidden Excel sheets carry `hidden: true`; visible sheets omit the flag. A spreadsheet is `json: { sheets: [{ name, columns, rows, hidden?, formulas?, merges?, images?, images_left_out? }] }`. `rows` are the cells,
row-major, each `string`, `number`, `boolean` or `null` (empty): numbers stay numbers, a date or time is ISO
(`2026-10-30`, `2026-01-02T13:45:00`, `13:45:00`), a formula is its cached value or `null` when missing.
`formulas` lists each expression as `{ cell, formula }` using the original A1 address. The reader never evaluates it.
The workbook or delimited table may contain up to two million cells including padding. `columns` are
the first row's names when that row is distinct text, no merge touches it and another row follows (it then leaves
`rows`), else `A`, `B`, …. `merges` are `{ row, col, rows, cols }` and `images` `{ name, row, col }` (a picture drawn on
the sheet, at its top-left anchor cell; xlsx drawings, ods pictures anchored to a cell), both indexed into `rows`;
`images_left_out` counts those the answer had no room for (Limits). A csv
or tsv is one sheet named after the file, its delimiter sniffed (comma, semicolon, tab or pipe), quoted fields kept, its
values typed from their text (`007` stays text). A `.json` file is its parsed value, as is.

| Format                     | Engine                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pdf                        | MuPDF's `mutool trace` per page under our layout (below); pictures from Poppler's `pdfimages`                                                                             |
| docx doc pptx              | office_oxide's document model: hidden text and deleted revisions out; footnotes, text boxes, content controls, merged cells and nested tables kept; slides as `<section>` |
| odt odp ppt rtf            | LibreOffice into docx or pptx, then office_oxide                                                                                                                          |
| xlsx xls                   | Calamine: typed cells and merges; a picture on a sheet from the package's drawing parts                                                                                   |
| ods                        | LibreOffice into xlsx, then Calamine                                                                                                                                      |
| csv tsv · json             | the text · `JSON.parse` → `json`                                                                                                                                          |
| html                       | parse5, then only the allowed elements; `data:` images become image files, remote ones go                                                                                 |
| txt md · png jpeg gif webp | `<pre>` · one `<img>`                                                                                                                                                     |
| zip tar tgz                | the files listed, or the one `options.entry` names read as its own type (archives nest four deep)                                                                         |

Anything else answers `415`. Each engine is a program of its own, started for one file: all it held ends with it. Nothing
but the answer enters this server, and the file reaches an engine from the disk.

**Bursts.** A spike waits in a durable queue on the volume: SQLite holds what each job is, and its file and answer lie beside
it, so a queued job costs a row and this server holds no file. Each ingest runs in a process of its own, `CONVERT_CONCURRENCY`
at once: the server stays small and answers throughout, a file that hangs or eats its memory ends alone at its wall, and all
a read held goes when it exits. Claims are fair: the lane (`?lane`, the caller's tenant) with the fewest jobs running first,
then a page looked at ahead of bulk reads, then the oldest.

**A PDF** is read from its own structure: never pixels, never a model, never OCR. The file is cut into ranges of 64 pages or
more, one per CPU and at most eight, and `mutool trace` streams each one. `{ pictures: false }` leaves pictures out and a page
with no text says `No text on this page.`; `{ page: n }` is one page as a 200 dpi greyscale JPEG, from Poppler. A file is
read 1,000 pages at a time, so its length is bound by the read's time alone. Posted to
`/v1/ingest/raw` with `sha256`, a PDF or an archive stays an hour past its last read, by caller, and the next read sends no
body. A body that does not match its hash answers `400`. Each page is read as shown (its `/Rotate` and every matrix applied):
positioned text runs, vector paths and painted pictures. Ruled tables: the page's horizontal and vertical rules (strokes and thin filled bars), joined where collinear,
make a grid per connected set; a missing inner rule merges cells (`colspan`, `rowspan`), a grid inside another's cell
nests there, and a grid ending a page continues the one opening the next page with the same columns. A grid with a word
across a rule, a merge that is not a rectangle or mostly empty cells is no table. Unruled tables: ≥ 3 consecutive lines
whose em-wide gaps line up into ≥ 2 columns of short cells, every line in a column, with no vertical rule between them;
prose in columns, CJK lines and a chart's axis labels stay paragraphs. Every other word is text: lines cut at gutters are
read in order by recursive cuts (two prose columns one after the other; label and value pairs stay on their line), then
run into headings (a short block set larger than the body, its level the rank of its size, or all bold over plainer
text), list items (a bullet or number, then its hanging indent) and paragraphs (while the leading, size, weight and left
edge hold), bold and italic kept inline. Every word of the text layer lands exactly once: an invisible OCR layer, render
mode 3, is text like any other, and a word laid over itself counts once. Pictures stand in reading order: an upright JPEG
is returned as stored, any other picture as a PNG, one turned on its page rendered as the page shows it, and a picture
painted on many pages is one image. A pattern fill's tiles are no pictures.

**Audio and video** are transcribed: ffmpeg normalises the audio track to mono 16 kHz 32 kbps mp3, and an audio-input chat model
(`CONVERT_TRANSCRIBE_MODEL` at `CONVERT_AI_BASE_URL`'s chat completions, JSON-schema answers) hears it in 300 s chunks
overlapping by 15 s; the speakers heard so far go into each chunk's prompt so labels carry, overlaps are merged once, and
a 429 or 5xx is retried twice. A container (mp4, m4a, webm, ogg or an `audio/*` type) is read from its audio track; a
video's picture is never decoded, and the file is read from the disk at any size a file may have. ffmpeg opens only the containers (mp4, mov, 3gp, webm, ogg, wav, mp3, aac, flac, amr, aiff,
caf) and sounds listed in `src/opens.ts`; anything else, such as avi or wma, is refused. `options` is `{ diarize?, language?, speakers?, prompt? }`. The `html` is one
`<section data-speaker="S1" data-start="12.3" data-end="15"><time>00:00:12</time> text</section>` per segment (seconds,
one decimal); the model's usage, summed over the chunks as the provider reports it, is `meta.usage`.

**Locked files.** `options.password` (on `/v1/ingest/raw` the `x-ingest-password` header, base64 of its UTF-8, never the
URL) opens a password-protected PDF or Office file: MuPDF's `mutool clean -D` writes an open copy of a PDF, and
officecrypto-tool decrypts ECMA-376 agile or standard encryption (xlsx, docx, pptx) and the binary formats' RC4 (xls, doc,
ppt); the copy is then read as any other file. Without a password a locked file fails `<name> is password-protected: read
it again with its password`; a wrong one fails `the password does not open <name>`. The password lives in the job's row
until the job settles and on `mutool`'s process arguments; no answer or log quotes it.

**No OCR.** No engine here reads pixels for words, and no OCR language data or model of any kind is in the image: its build
fails if one arrives with a package.

## Conversion

`page` (`A4`, `A3`, `Letter`) and `landscape` are a PDF's. `reference` is base64 of a docx, pptx or odt whose styles,
headers and footers the output takes (pandoc's `--reference-doc`); a docx without one is A4 portrait with the PDF's
margins. Standard HTML is read for its structure.

Submit `from: "layout-html"` with `to: "pdf"` to preserve the layout's print CSS. The image ships
playwright-core's headless Chromium at `CONVERT_CHROMIUM_EXECUTABLE` (`/opt/chromium/headless_shell`)
and runs it as the unprivileged `convert` user with Chromium's own sandbox, whose user, PID and network
namespaces need `seccomp.json` too. Name `'Noto Sans CJK SC'` in the layout's CSS: an
unnamed family falls back to DejaVu Sans and the Japanese CJK face. Use the version matching the approved layout when
comparing PDF geometry. Embed fonts and images as data URIs. The renderer blocks
scripts, local files and network requests.

`src/convert.lua` runs on every conversion: Chinese falls back to Noto Sans CJK SC (the image's one CJK family) in a PDF,
a long table breaks across pages, a table column is as wide as what it holds (a table too wide for the page goes into smaller text, its amounts whole and its names wrapped), a long identifier or timestamp in a table cell wraps inside its column, a table cell starting `- `, `+ `, `1. `, `= ` or `/ ` stays text, and a data-URI image
is not its own description in a docx, pptx or odt.

```bash
curl -N -H 'authorization: Bearer my-key' -H 'content-type: application/json' \
  -d '{"from":"markdown","to":"pdf","source":"# Hello"}' localhost:8090/v1/convert
```

## Configuration

| Variable                      | Default                      |                                                                                                      |
| ----------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| `CONVERT_API_KEYS`            | one of the two               | comma-separated API keys                                                                             |
| `CONVERT_CLIENT_KEYS`         | one of the two               | comma-separated ML-DSA-65 public keys of clients that sign; the server refuses to start with neither |
| `CONVERT_CONCURRENCY`         | CPU count                    | conversions one replica runs at once; give it 1 GiB for each, 2 GiB at least (Limits)                |
| `CONVERT_MAX_QUEUED`          | 100000                       | queued jobs before `429`; so is a volume with under 1 GiB free                                       |
| `CONVERT_MAX_BYTES`           | 20 MiB                       | any JSON body: a conversion, an ingest with its file in base64, a job, a transform (`413`)           |
| `CONVERT_INGEST_MAX_BYTES`    | 2 GiB                        | a file sent as the body itself, to `/v1/ingest/raw` or `/v1/kept` (`413`)                            |
| `CONVERT_INGEST_TIMEOUT_S`    | 1800                         | one ingest's wall; past it its process group is killed                                               |
| `CONVERT_TIMEOUT_S`           | 60                           | one conversion's or transform's wall; the job fails past it                                          |
| `CONVERT_CHROMIUM_EXECUTABLE` | set in the image             | sandboxed Chromium executable for layout HTML PDF jobs                                               |
| `CONVERT_PANDOC_HEAP`         | 512m                         | pandoc's heap ceiling (`+RTS -M`)                                                                    |
| `CONVERT_RETAIN_S`            | 3600                         | how long a settled job and its bytes are kept                                                        |
| `CONVERT_AI_BASE_URL`         | https://openrouter.ai/api/v1 | the transcription model's OpenAI-compatible API                                                      |
| `CONVERT_AI_API_KEY`          | none                         | its key; without it (or the model) audio is `503`                                                    |
| `CONVERT_TRANSCRIBE_MODEL`    | none                         | an audio-input chat model, e.g. `qwen/qwen3.8-omni-flash`                                            |
| `CONVERT_DATA`                | `/var/lib/convert`           | where the queue (`jobs.db`), waiting files and answers live                                          |
| `PORT`                        | 8080                         |                                                                                                      |

## Limits

They are set for a container of 2 GiB that runs two jobs at once, as Norbital hosts run it: 256 MiB for the server and
896 MiB for each job, so that two jobs at their most fit together. The arithmetic is in `src/budget.kernel.ts`. "Left
out" keeps the rest of the answer and says so in it; "refused" answers or fails with the reason.

| What                                                            | Limit                                                                                                  | Past it                                                                                                                 | Why                                                                                           |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| A JSON body, a file in base64 included                          | 20 MiB, so a file of 15 (`CONVERT_MAX_BYTES`)                                                          | refused, `413`; `/v1/ingest` names the raw route                                                                        | the one server process all callers share holds 5 times its size: 40 MiB would take all it has |
| A file sent as itself                                           | 2 GiB (`CONVERT_INGEST_MAX_BYTES`)                                                                     | refused, `413`                                                                                                          | the volume; it streams to the disk                                                            |
| of those, text, HTML, JSON, CSV, TSV and pictures               | 64 MiB                                                                                                 | refused, `413`                                                                                                          | they are read whole, text and JSON records in 10 times their size                             |
| The volume's free space; the queue                              | 1 GiB; 100,000 jobs (`CONVERT_MAX_QUEUED`)                                                             | `429`, `Retry-After`                                                                                                    | the queue and every waiting file live there                                                   |
| A signed request                                                | 60 s either way, once                                                                                  | refused, `401`                                                                                                          | a captured request is no use later                                                            |
| The pictures of one answer                                      | 128 MiB                                                                                                | left out: `[picture left out: …]` in the picture's place, `images_left_out` on a sheet; smaller ones after it still fit | a Word file's pictures take 6 times their size                                                |
| A page as a picture, a picture turned on its page               | 64 Mi pixels (67,108,864)                                                                              | drawn at a lower resolution than 200 dpi or its own; an A0 page still fits                                              | memory                                                                                        |
| A workbook or delimited table                                   | 2,000,000 cells, padding included                                                                      | refused                                                                                                                 | every cell is held at once, a formula each in 820 MiB                                         |
| A workbook's parts                                              | 50,000; 256 MiB unpacked each, 2 GiB together, 1,000 times their packed size; no zip64; an xls 128 MiB | refused                                                                                                                 | a zip bomb                                                                                    |
| An archive                                                      | 50,000 files; 256 MiB unpacked each, a tar 2 GiB in all; 1,000 times the packed size; 4 deep; no zip64 | refused                                                                                                                 | a zip bomb                                                                                    |
| A file of an archive read as text, HTML, JSON, CSV or a picture | 16 MiB                                                                                                 | refused; it is still listed                                                                                             | it is read whole beside the archive's own                                                     |
| An Office file opened with a password                           | 128 MiB                                                                                                | refused; without a password a larger one is read unchecked for a lock                                                   | decrypting takes 6.5 times its size                                                           |
| A read's time                                                   | 30 min (`CONVERT_INGEST_TIMEOUT_S`)                                                                    | fails; its engines end with it                                                                                          | a slot others wait for                                                                        |
| What an engine writes during a read or a print to PDF           | 256 MiB as its answer, 1 GiB in one file                                                               | fails                                                                                                                   | memory; the space the volume keeps free                                                       |
| A picture or video frame given to `ffmpeg`                      | 64 Mi pixels: a photo of 48 or 64 megapixels passes, one of 108 does not                               | refused before it is decoded: `A picture has 12000x9000 pixels, over the 67,108,864 one may have.`                      | ffmpeg holds up to 13 bytes a pixel                                                           |
| One block of `ffmpeg`'s memory                                  | 896 MiB                                                                                                | fails, `Cannot allocate memory`                                                                                         | a job's share                                                                                 |
| A transform                                                     | 16 files in, 200 arguments; 100 files and 64 MiB out                                                   | refused; asks for less                                                                                                  | the server holds the answer                                                                   |
| What pandoc writes for a conversion; a preview                  | 64 MiB; 8 MiB                                                                                          | fails; `413`                                                                                                            | the disk; the server holds a preview                                                          |
| A conversion's or transform's time; pandoc's heap               | 60 s (`CONVERT_TIMEOUT_S`); 512 MiB (`CONVERT_PANDOC_HEAP`)                                            | fails                                                                                                                   | a slot others wait for; memory                                                                |

No limit foresees every file: HTML of a million small elements, or a picture `ffmpeg` is told to scale up to hundreds of
megapixels, may still take more than a job's share. Where the container runs out, the kernel ends the largest program, at
times one beside it too, and the job fails with `The read ran out of memory.` or `ffmpeg ran out of memory`. The server
and the jobs in the queue go on.

## Scaling and durability

Jobs live in one SQLite file (WAL) on the data volume. Every replica mounting it serves every route and claims the next
queued job when it has a free slot, so work spreads across replicas whichever one took the request; put any load balancer
(or Docker's service DNS) in front. A claim is a lease the replica renews every 5 s: a replica that dies has its jobs
queued again within 15 s (three attempts, then the job fails). `SIGTERM` stops claiming and finishes what is running.
`compose.yml` runs two replicas: `docker compose up -d --scale convert=4`.

The queue is one host's: SQLite's WAL needs the replicas on one kernel. Across hosts, run one stack per host behind a
load balancer that keeps a job's calls on the host that took it, or move the queue to Postgres.

pandoc runs with `--sandbox` (it reads only the files on its command line: no local files, no fetched resources), under the
lock above, with a heap ceiling and a hard timeout, as an unprivileged user.

## Development

```bash
bun install --frozen-lockfile
bun run test                                     # offline worker, queue and scripted extraction
bun run test:parsers                             # include native parsers on a provisioned machine
docker build --target test -t convert-test .
docker run --rm --network none --security-opt seccomp=seccomp.json \
  -v "$PWD/../../packages/fuselage-cli/test-offline.mjs:/app/test-offline.mjs:ro" \
  convert-test bun --bun --preload=/app/test-offline.mjs node_modules/vitest/vitest.mjs run
```

pandoc is GPL-2.0-or-later, Typst Apache-2.0, ffmpeg LGPL/GPL (Ubuntu build), MuPDF AGPL-3.0, Poppler GPL-2.0-or-later,
LibreOffice MPL-2.0, office_oxide MIT or Apache-2.0, Calamine MIT, parse5 MIT; this server is AGPL-3.0.
