# Norbital Convert on Bun 1.5: pandoc + Typst (from the pandoc/typst image) write; MuPDF and Poppler read PDFs,
# office_oxide and LibreOffice documents and slides, Calamine sheets. Ubuntu 26.04: its Poppler and MuPDF are current.
FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 AS bun

# Bun installs and runs. This install serves the build (AOT compilation, Chromium's version, the test image), never the runtime.
FROM bun AS dependencies
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --production --frozen-lockfile --ignore-scripts

# AOT-compiled server and ingest worker program files (`--compile-in-place` preserves `/app/src/` asset & external resolution).
FROM dependencies AS aot-build
COPY tsconfig.json ./
COPY src ./src
RUN bun run build

# The system graph's install inputs and their digest, with the procedure that installs them: a change to either is a
# new graph (`system-graph.sh`).
FROM bun AS system-graph
COPY package.json bun.lock bunfig.toml /opt/system/convert/
COPY system-graph.sh /opt/system-graph.sh
RUN cd /opt/system/convert \
	&& { uname -m; bun --version; sha256sum /opt/system-graph.sh package.json bun.lock bunfig.toml; } \
		| sha256sum | cut -c1-16 >.digest

# pandoc's reference.docx with an A4 portrait section and the PDF's 1.25 in margins: pandoc's own has no page size.
FROM pandoc/typst:3.9-ubuntu AS a4
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends zip unzip && mkdir /a4 && cd /a4 \
	&& pandoc -o a4.docx --print-default-data-file reference.docx \
	&& unzip -q a4.docx word/document.xml \
	&& sed -i 's|</w:footnotePr>|&<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1800" w:right="1800" w:bottom="1800" w:left="1800" w:header="720" w:footer="720" w:gutter="0"/>|' word/document.xml \
	&& grep -q 'w:w="11906"' word/document.xml && zip -q a4.docx word/document.xml

# office_oxide's released program, by architecture and digest.
FROM bun AS office-oxide
WORKDIR /
ARG OFFICE_OXIDE=0.1.16
RUN set -e; case "$(uname -m)" in \
		aarch64) arch=aarch64 sum=a906dd318cad572bf72078e6fc5ba01e87f6edfad05900393ec0f7278e2d3975 ;; \
		x86_64) arch=x86_64 sum=4b250294ebe830085641c62dd0fa21b5e555145dbeb542371f43050470389494 ;; \
	esac; \
	bun -e "const r = await fetch(process.argv[1]); await Bun.write('o.tgz', await r.arrayBuffer());" \
		"https://github.com/yfedoseev/office_oxide/releases/download/v$OFFICE_OXIDE/office_oxide-linux-$arch-$OFFICE_OXIDE.tar.gz"; \
	echo "$sum  o.tgz" | sha256sum -c -; tar xzf o.tgz ./office-oxide

# The headless Chromium shell matching the pinned playwright-core, at one path on either architecture; the arm64
# build ships its symbol table, which strip drops.
FROM dependencies AS chromium
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends binutils \
	&& PLAYWRIGHT_BROWSERS_PATH=/ms-playwright bun node_modules/playwright-core/cli.js install chromium-headless-shell \
	&& mv /ms-playwright/chromium_headless_shell-*/chrome-* /opt/chromium \
	&& { [ -e /opt/chromium/headless_shell ] || ln -s chrome-headless-shell /opt/chromium/headless_shell; } \
	&& strip "$(readlink -f /opt/chromium/headless_shell)"

FROM ubuntu:26.04 AS runtime
# One CJK family (Noto Sans CJK, regular and bold) so Chinese in a PDF is not empty boxes; the Serif files go.
# ffmpeg normalises audio for transcription, and edits pictures, video and sound (src/confined.ts); src/opens.ts lists all it opens. MuPDF and Poppler read PDFs.
# Chromium's headless shell links ATK and its AT-SPI bridge, AT-SPI and two X extensions the rest does not bring.
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends tini util-linux fonts-noto-cjk fonts-dejavu-core ffmpeg \
		poppler-utils poppler-data mupdf-tools libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
		ca-certificates liblua5.4-0 libgmp10 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libxcomposite1 libxdamage1 \
	&& rm -rf /var/lib/apt/lists/* /usr/share/fonts/opentype/noto/NotoSerifCJK-* \
	&& groupadd -r -g 10001 convert && useradd -r -u 10001 -g convert convert \
	&& mkdir -p /var/lib/convert && chown convert:convert /var/lib/convert \
	&& mkdir /packages && chown 1000:1000 /packages
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=a4 /usr/local/bin/pandoc /usr/local/bin/typst /usr/local/bin/
COPY --from=office-oxide /office-oxide /usr/local/bin/
COPY --from=chromium /opt/chromium /opt/chromium
WORKDIR /app
COPY package.json ./
# No dependencies in the image: `node_modules` links to this image's graph in the package store at /packages (an empty
# directory owned by uid 1000, so a fresh named volume is the installer's), which `system-graph.sh` installs first.
COPY --from=system-graph /opt/system /opt/system
COPY --from=system-graph --chmod=0555 /opt/system-graph.sh /opt/system-graph.sh
RUN ln -s "/packages/system/convert/$(cat /opt/system/convert/.digest)/node_modules" node_modules
COPY --from=aot-build /app/build/server.aot /app/build/worker.aot ./build/
COPY src/convert.lua ./src/convert.lua
COPY --from=a4 /a4/a4.docx ./src/a4.docx
# No OCR package and no OCR language data or model on disk (the published binding has OCR code compiled in; the
# service never asks for it, which tests/ingest.test.ts proves).
RUN ! dpkg-query -W -f '${Package}\n' | grep -Ei 'tesseract|leptonica|liblept|paddle|easyocr|ocrad|cuneiform|gocr' \
	&& ! find / -xdev \( -iname '*tesseract*' -o -iname '*tessdata*' -o -iname 'liblept*' -o -iname '*paddle*' \
		-o -iname '*easyocr*' -o -iname '*.traineddata' -o -iname '*.onnx' \) -print | grep .
USER convert
ENV CONVERT_DATA=/var/lib/convert PORT=8080 NODE_ENV=production \
	CONVERT_CHROMIUM_EXECUTABLE=/opt/chromium/headless_shell
VOLUME /var/lib/convert
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s CMD bun -e "fetch('http://localhost:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/bun", "--aot-program-file", "/app/build/server.aot"]

FROM dependencies AS test-dependencies
RUN bun install --frozen-lockfile --ignore-scripts

FROM runtime AS test
USER root
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends poppler-utils unzip && rm -rf /var/lib/apt/lists/* \
	&& rm node_modules
COPY --from=test-dependencies /app/node_modules ./node_modules
COPY src ./src
COPY tests ./tests
COPY tsconfig.json ./
# Vitest writes its API token and cache under node_modules.
RUN mkdir node_modules/.vitest node_modules/.vitest-cache && chown convert:convert node_modules/.vitest node_modules/.vitest-cache
USER convert
ENV CONVERT_TEST_PARSERS=1
CMD ["/usr/local/bin/bun", "--bun", "node_modules/vitest/vitest.mjs", "run"]

FROM runtime AS final
