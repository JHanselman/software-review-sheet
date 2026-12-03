/*
 * Fill in the review sheet from the paper.
 *
 * The reviewer picks the paper's PDF (or its LaTeX source). It is read entirely in the browser:
 * PDFs with the bundled pdf.js (vendor/pdfjs), LaTeX/text files directly. Nothing is uploaded.
 *
 * Simple pattern matching then proposes values for the sheet (title, authors, code links,
 * software and versions, hardware, running times, availability/license statements, AI disclosure).
 * Only factual information is extracted: assessments such as the role of the code (part 5), installation
 * and running (parts 7, 9) or correctness (part 10) are left entirely to the reviewer.
 * Every proposal is shown with the passage it was found in, and only the ones the reviewer
 * ticks are filled in. Text is never overwritten: it is added below what is already there.
 */
(function () {
  'use strict';

  var PDFJS_SRC = 'vendor/pdfjs/pdf.min.js';
  var BREAK = '\u2029';   // marks a sentence boundary that has no punctuation (heading, change of font)
  var PDFJS_WORKER = 'vendor/pdfjs/pdf.worker.min.js';
  var MAX_PAGES = 80;

  /* ------------------------------------------------------------------ *
   *  Reading files                                                      *
   * ------------------------------------------------------------------ */

  var pdfjsPromise = null;
  function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (pdfjsPromise) return pdfjsPromise;
    pdfjsPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = PDFJS_SRC;
      s.onload = function () {
        if (!window.pdfjsLib) { reject(new Error('pdf.js did not load')); return; }
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
        resolve(window.pdfjsLib);
      };
      s.onerror = function () { pdfjsPromise = null; reject(new Error('Could not load the PDF reader (' + PDFJS_SRC + ').')); };
      document.head.appendChild(s);
    });
    return pdfjsPromise;
  }

  function readAsArrayBuffer(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
      r.readAsArrayBuffer(file);
    });
  }
  function readAsText(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result)); };
      r.onerror = function () { reject(r.error); };
      r.readAsText(file);
    });
  }

  // Returns { kind, pages: [string], meta: {title, author}, links: [{url, page}], titleGuess, authorGuess }
  function readPdf(file, progress) {
    return Promise.all([loadPdfJs(), readAsArrayBuffer(file)]).then(function (res) {
      var pdfjsLib = res[0];
      return pdfjsLib.getDocument({ data: new Uint8Array(res[1]), isEvalSupported: false }).promise;
    }).then(function (pdf) {
      var doc = { kind: 'pdf', pages: [], meta: {}, links: [], firstPageLines: [], numPages: pdf.numPages };
      var n = Math.min(pdf.numPages, MAX_PAGES);
      var chain = pdf.getMetadata().then(function (md) {
        var info = (md && md.info) || {};
        doc.meta = { title: info.Title || '', author: info.Author || '' };
      }).catch(function () {});
      for (var i = 1; i <= n; i++) {
        (function (pageNo) {
          chain = chain.then(function () {
            if (progress) progress(pageNo, n);
            return pdf.getPage(pageNo);
          }).then(function (page) {
            return Promise.all([page.getTextContent(), page.getAnnotations().catch(function () { return []; })]);
          }).then(function (r) {
            var lines = buildLines(r[0].items);
            // a clear change of font size (footnote, caption, heading) ends a sentence
            // typical length of a full line of text (ignoring formula fragments such as subscripts)
            var lens = lines.filter(function (l) { return l.text.length >= 25 && /[A-Za-z]{3,}/.test(l.text); })
              .map(function (l) { return l.text.length; }).sort(function (a, b) { return a - b; });
            var median = lens[Math.floor(lens.length * 0.75)] || 70;
            var heading = [];   // which lines are (part of) a heading
            lines.forEach(function (l, k) {
              var prev = lines[k - 1];
              heading[k] = headingLike(l, median) ||
                (k > 0 && heading[k - 1] && l.font === prev.font && l.text.length < 0.85 * median && !/^\(?(https?:|www\.)/i.test(l.text));
            });
            doc.pages.push(lines.map(function (l, k) {
              var prev = lines[k - 1];
              var brk = prev && (Math.abs(l.size - prev.size) > 1.2 ||
                (l.font !== prev.font && (heading[k - 1] || heading[k]) && !/[,:(\-]$|\b(at|from|via|in|on|here|see|and|or|the|of|to|is|are|by|with|for|a|an)$/i.test(prev.text)));
              return (brk ? BREAK + '\n' : '') + l.text;
            }).join('\n'));
            if (pageNo === 1) doc.firstPageLines = lines;
            r[1].forEach(function (a) {
              if (a && a.url) doc.links.push({ url: a.url, page: pageNo });
            });
          });
        })(i);
      }
      return chain.then(function () { return doc; });
    });
  }

  // Group pdf.js text items into lines (by baseline), keeping the font size
  // A short line in its own font that starts like a heading ("4.1. Examples", "Acknowledgements")
  function headingLike(l, median) {
    return l.text.length < 0.85 * median && /\s/.test(l.text) && /^(\d+(\.\d+)*\.?\s+)?[A-Z]/.test(l.text) && !/[,;:]$/.test(l.text) &&
      /[A-Za-z]{3,}/.test(l.text) && !/^\(?(https?:|www\.)/i.test(l.text);
  }

  function buildLines(items) {
    var lines = [], cur = null;
    items.forEach(function (it) {
      if (typeof it.str !== 'string') return;
      var y = it.transform ? it.transform[5] : 0;
      var size = it.transform ? Math.round(Math.hypot(it.transform[2], it.transform[3]) * 10) / 10 : 0;
      if (cur && Math.abs(cur.y - y) <= Math.max(2, size * 0.4)) {
        var gap = it.transform ? it.transform[4] - cur.xEnd : 0;
        cur.text += (gap > size * 0.15 && !/\s$/.test(cur.text) && !/^\s/.test(it.str) ? ' ' : '') + it.str;
        cur.size = Math.max(cur.size, size);
      } else {
        if (cur) lines.push(cur);
        cur = { text: it.str, y: y, size: size, fonts: {} };
      }
      if (it.fontName && it.str.trim()) cur.fonts[it.fontName] = (cur.fonts[it.fontName] || 0) + it.str.trim().length;
      if (it.transform) cur.xEnd = it.transform[4] + (it.width || 0);
      if (it.hasEOL) { lines.push(cur); cur = null; }
    });
    if (cur) lines.push(cur);
    var DIA = { '¨': '\u0308', '´': '\u0301', '`': '\u0300', 'ˆ': '\u0302', '˜': '\u0303', '¸': '\u0327', 'ˇ': '\u030C' };
    return lines.map(function (l) {
      l.font = Object.keys(l.fonts || {}).sort(function (a, b) { return l.fonts[b] - l.fonts[a]; })[0] || '';
      l.text = l.text.replace(/(^|[\s(])`(?=-)/g, '$1ℓ').replace(/([^\s]?)(\s?)([¨´`ˆ˜¸ˇ])\s?([A-Za-z])/g, function (m, before, sp, d, c) {
          // "First ´etale" -> "First étale", "L ¨OVELACE" -> "LÖVELACE": keep a space only between two words
          var keep = sp && /[a-z]/.test(before) && /[a-z]/.test(c);
          return before + (keep ? ' ' : '') + (c + DIA[d]).normalize('NFC');
        })
        .replace(/(^|[\s(])`(?=-)/g, '$1ℓ')
        .replace(/\s+/g, ' ').trim();
      return l;
    }).filter(function (l) { return l.text; });
  }

  function readTex(file) {
    return readAsText(file).then(function (src) {
      var isTex = /\.tex$/i.test(file.name);
      var noComments = isTex ? src.replace(/(^|[^\\])%.*$/gm, '$1') : src;
      return { kind: isTex ? 'tex' : 'text', pages: [isTex ? texToText(noComments) : src], meta: {}, links: [], tex: isTex ? noComments : null };
    });
  }

  /* ------------------------------------------------------------------ *
   *  Text helpers                                                       *
   * ------------------------------------------------------------------ */

  // Page text as one paragraph: undo line breaks and hyphenation
  function flatten(t) {
    var out = '', prev = '', pending = false;
    t.split('\n').forEach(function (raw) {
      if (raw.indexOf(BREAK) >= 0) { pending = true; raw = raw.split(BREAK).join(''); }
      var line = raw.replace(/\s+/g, ' ').trim();
      if (!line) return;
      if (!out) { out = line; prev = line; pending = false; return; }
      var tok = (out.match(/\S+$/) || [''])[0];
      var first = line.split(' ')[0].replace(/[.,;:)]+$/, '');
      if (continuesUrl(tok, line) && (!pending || /[-_\/.~0-9]/.test(first) || /[a-z][A-Z]/.test(first))) {
        out += line;                                   // URL broken across lines (also across a font change)
        pending = false;
      } else if (pending) {
        out += ' ' + BREAK + ' ' + line;               // e.g. a footnote below the body text
        pending = false;
      } else if (/[a-z]-$/.test(out) && /^[a-z]/.test(line)) {
        // hyphenation: drop the hyphen, unless the line continues with a typical second half of a compound
        out = COMPOUND.test(line) ? out + line : out.slice(0, -1) + line;
      } else if ((isHeading(prev) || /^\(?(https?:\/\/|www\.)\S+$/i.test(tok)) && /^[A-Z]/.test(line)) {
        out += ' ' + BREAK + ' ' + line;               // heading, or a link ending the line followed by a new sentence
      } else {
        out += ' ' + line;
      }
      prev = line;
    });
    return out;
  }
  var COMPOUND = /^(assisted|aided|based|free|like|scale|order|dimensional|theoretic|specific|step|level|point|valued|known|defined|called|wise|dependent|independent|time|core|source|precision|bit|digit|art|world|class|type|style|term|case|purpose|consuming|intensive|checking|verified|generated|reviewed|readable|friendly|written)\b/;
  // Does `line` continue the URL that ends the previous line? PDFs break long URLs at '/', '.', '-' etc.,
  // but a URL can just as well end the line, followed by punctuation and the rest of the sentence.
  var COMMON_WORDS = /^(the|a|an|and|or|for|to|of|in|on|at|by|with|from|as|is|are|was|were|be|it|its|this|that|these|those|which|where|who|we|our|you|see|also|there|here|has|have|can|contains?|includes?|provides?|gives?|under|via|using|but|not|all|more|details?|further)$/i;
  function continuesUrl(tok, line) {
    if (!/^\(?(https?:\/{0,2}\S*|www\.\S*|doi:\S*)$/i.test(tok)) return false;
    var next = line.split(' ')[0];
    if (/^[\/?#&=]/.test(next) && !/[.,;:)]$/.test(tok)) return true;
    if (/:\/\/\S+\/[\w.-]*[a-z0-9]$/i.test(tok) && /^[a-z0-9][\w.-]*\/[\w.\/-]*[).,;]?$/i.test(next) && !COMMON_WORDS.test(next.split('/')[0])) return true;   // ".../cy" | "cles-code/"
    if (/:\/\/[^\/]*$/.test(tok) && /[a-z0-9]$/i.test(tok) && /^[a-z0-9-]*\.[a-z0-9.-]*\//i.test(next)) return true;   // host name broken                // ".../computeralgebra" | "/team/..."
    if (/^https?:\/{0,2}$/i.test(tok.replace(/^\(/, ''))) return /^\/{0,2}[\w.-]/.test(next);   // "https:" | "//host/..."
    if (COMMON_WORDS.test(next.replace(/[^\w]+$/, ''))) return false;
    if (/\/$/.test(tok)) return /^[\w~%.-]/.test(next);                              // .../ | path
    if (/[_\-#=?&~%]$/.test(tok)) return /^[\w]/.test(next);
    if (/\.$/.test(tok) && /^\d+(\.\d+)*\.?$/.test(next)) return false;                  // "...data." | "5.3 Results"
    if (/\.$/.test(tok)) return /^[a-z0-9]/.test(next) && /^[\w.\/-]+[\w\/]$/.test(next.replace(/[).,;:]+$/, ''));
    return false;                                                                // ':' ';' ',' ')' end the URL
  }

  function isHeading(line) {
    return line.length < 60 && line.split(' ').length <= 8 && /^[A-Z0-9]/.test(line) && !/[.,;:!?\-]$/.test(line);
  }

  // Rough conversion of a LaTeX body to plain text, good enough for pattern matching
  function texToText(src) {
    var i = src.indexOf('\\begin{document}');
    var t = i >= 0 ? src.slice(i + 16) : src;
    t = t.replace(/\\begin\{thebibliography\}/g, '\nReferences\n').replace(/\\bibliography\{[^}]*\}/g, '\nReferences\n');
    t = t.replace(/\\url\{([^}]*)\}/g, '$1').replace(/\\href\{([^}]*)\}\{([^}]*)\}/g, '$2 ($1)');
    t = t.replace(/\\(?:sub)*section\*?\s*(?:\[[^\]]*\])?\{([^}]*)\}/g, '\n$1\n');
    t = t.replace(/\\(?:cite[a-z]*|ref|eqref|cref|Cref|autoref)\s*(?:\[[^\]]*\])?\{[^}]*\}/g, '[?]').replace(/\\label\{[^}]*\}/g, '');
    t = t.replace(/\\(begin|end)\{[^}]*\}(\[[^\]]*\])?/g, '\n').replace(/\\item\b/g, '\n');
    for (var k = 0; k < 3; k++) t = t.replace(/\\(?:emph|textbf|textit|texttt|textsc|mathrm|text)\{([^{}]*)\}/g, '$1');
    t = t.replace(/\\\\/g, '\n').replace(/~/g, ' ').replace(/\\([%&_#$])/g, '$1');
    t = t.replace(/\\(?:"|')\{?([a-zA-Z])\}?/g, function (m, c) { return accent(m, c); });
    t = t.replace(/\\(?:maketitle|noindent|medskip|bigskip|smallskip|newpage|clearpage)\b/g, '');
    return t;
  }

  function cleanTex(s) {
    return String(s)
      .replace(/\\(thanks|footnote|address|email|urladdr|curraddr|subjclass|keywords|date)\s*(\[[^\]]*\])?\{(?:[^{}]|\{[^{}]*\})*\}/g, '')
      .replace(/\\\\(\[[^\]]*\])?/g, ' ')
      .replace(/\\and\b/g, ', ')
      .replace(/\\(?:"|')\{?([a-zA-Z])\}?/g, function (m, c) { return accent(m, c); })
      .replace(/\\[a-zA-Z]+\*?\s*(\[[^\]]*\])?/g, '')
      .replace(/[{}~]/g, function (c) { return c === '~' ? ' ' : ''; })
      .replace(/\$([^$]*)\$/g, '$$$1$$')
      .replace(/\s+/g, ' ').trim();
  }
  function accent(m, c) {
    var umlaut = { a: 'ä', o: 'ö', u: 'ü', e: 'ë', i: 'ï', A: 'Ä', O: 'Ö', U: 'Ü' };
    var acute = { a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú', E: 'É' };
    return (m.charAt(1) === '"' ? umlaut[c] : acute[c]) || c;
  }

  function texArg(src, cmd) {
    // all arguments of \cmd[opt]{...} with balanced braces
    var out = [], re = new RegExp('\\\\' + cmd + '\\*?\\s*(?:\\[[^\\]]*\\])?\\s*\\{', 'g'), m;
    while ((m = re.exec(src))) {
      var i = re.lastIndex, depth = 1, start = i;
      while (i < src.length && depth > 0) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') depth--;
        i++;
      }
      out.push(src.slice(start, i - 1));
    }
    return out;
  }

  function sentenceAround(flat, index, len) {
    var start = index, end = index + len;
    var stop = /[.!?]\s+(?=[A-Z(]|\d+(?:\.\d+)*\.\s+[A-Z])|\s+(?=\d+\.\d+(?:\.\d+)*\.\s+[A-Z][a-z])|\s*•\s*|\s?\u2029\s?/g, m, s = 0;
    // find last sentence end before index
    while ((m = stop.exec(flat)) && m.index < index) {
      if (!/^[.!?]/.test(m[0])) s = m.index + m[0].length;
      else if (!/(e\.g|i\.e|cf|resp|Fig|Thm|Sec|et al|vs|approx|Prop|Lem|Ex|Eq)\.$/i.test(flat.slice(Math.max(0, m.index - 7), m.index + 1))) s = m.index + 1;
    }
    start = s;
    stop.lastIndex = end;
    while ((m = stop.exec(flat))) {
      if (!/^[.!?]/.test(m[0])) { end = m.index; break; }
      if (!/(e\.g|i\.e|cf|resp|Fig|Thm|Sec|et al|vs|approx|Prop|Lem|Ex|Eq)\.$/i.test(flat.slice(Math.max(0, m.index - 7), m.index + 1))) { end = m.index + 1; break; }
    }
    if (!m) end = Math.min(flat.length, end + 200);
    var text = flat.slice(start, end).trim();
    var lead = flat.slice(start, end).length - flat.slice(start, end).replace(/^\s+/, '').length;
    index -= lead;
    var relStart = index - start, relEnd = relStart + len;
    if (text.length > 320) {
      var a = Math.max(0, relStart - 140), b = Math.min(text.length, relEnd + 140);
      text = (a > 0 ? '…' : '') + text.slice(a, b) + (b < text.length ? '…' : '');
      relStart = relStart - a + (a > 0 ? 1 : 0); relEnd = relStart + len;
    }
    return { text: text, matchStart: relStart, matchEnd: relEnd };
  }

  // Find matches of re in every page; returns [{page, match, sentence}]
  function findAll(doc, re, limit) {
    var out = [];
    doc.flat.forEach(function (flat, p) {
      var r = new RegExp(re.source, re.flags.indexOf('g') >= 0 ? re.flags : re.flags + 'g'), m;
      while ((m = r.exec(flat)) && out.length < (limit || 50)) {
        out.push({ page: doc.kind === 'pdf' ? p + 1 : null, pageIndex: p, match: m, sentence: sentenceAround(flat, m.index, m[0].length) });
        if (m[0].length === 0) r.lastIndex++;
      }
    });
    return out;
  }

  // Skip matches in the bibliography (they rarely describe the paper's own setup)
  function notInReferences(doc) {
    return function (hit) {
      if (doc.refStart == null) return true;
      var page = hit.pageIndex + 1;
      return page < doc.refStart.page || (page === doc.refStart.page && hit.match.index < doc.refStart.index);
    };
  }

  function quote(hit) {
    return '“' + hit.sentence.text + '”' + (hit.page ? ' (p. ' + hit.page + ')' : '');
  }

  /* ------------------------------------------------------------------ *
   *  Detectors                                                          *
   * ------------------------------------------------------------------ */

  function swRe(name, ver, caseInsensitive) {
    return new RegExp('\\b(?:' + name + ')(?![A-Za-z_-])(?:\\s*(?:\\[[^\\]]{1,12}\\])?\\s*\\(?\\s*(?:version|ver\\.|release|v\\.?)?\\s*(' + (ver || 'V?\\d+(?:\\.\\d+)+(?:-\\d+)?') + ')(?![\\d.]*\\d))?', caseInsensitive ? 'i' : '');
  }
  var SOFTWARE = [
    ['Magma', swRe('Magma', 'V?\\d+(?:\\.\\d+)+(?:-\\d+)?|\\d{2}-\\d+', true)],
    ['SageMath', swRe('SageMath|Sage', null, true)],
    ['PARI/GP', swRe('PARI/GP|PARI|Pari/GP', null, true)],
    ['GAP', swRe('GAP')],
    ['Julia', /\b(?:in|using|with|of|for) Julia\b(?:\s*\(?\s*(?:version|v\.?)?\s*(\d+\.\d+(?:\.\d+)?))?|\bJulia(?: programming language| language| package| code|\.jl)\b|\bJulia\s*\(?\s*(?:version|v\.?)?\s*(\d+\.\d+(?:\.\d+)?)/],
    ['OSCAR', swRe('OSCAR|Oscar\\.jl')],
    ['Hecke', /\bHecke\.jl\b(?:\s*\(?\s*(?:version|v\.?)?\s*(\d+\.\d+(?:\.\d+)?))?|\bHecke (?:package|library|v\d)/],
    ['Nemo', swRe('Nemo\\.jl|Nemo')],
    ['Singular', /\bSingular\b(?!\s+(?:[Ff]ib|[Pp]oint|[Cc]urve|[Vv]alue|[Ll]oc|[Ss]eries|[Cc]ohomolog|[Hh]omolog|[Ss]upport|[Mm]oduli|[Vv]ector|[Ss]ubvariet|[Ss]ets?\b|[Ss]chemes?|[Mm]odels?|[Rr]eduction|[Pp]art|[Ii]ntegral|[Mm]easure|[Cc]ase|[Mm]odul))(?:\s*\(?\s*(?:version|v\.?)?\s*(\d+[.-]\d+(?:[.-]\d+)*))?/],
    ['Macaulay2', swRe('Macaulay ?2')],
    ['Mathematica', swRe('Mathematica', '\\d+(?:\\.\\d+)*', true)],
    ['Maple', swRe('Maple', '\\d{2,4}(?:\\.\\d+)?')],
    ['MATLAB', swRe('MATLAB', 'R?\\d{4}[ab]?|\\d+\\.\\d+', true)],
    ['Python', swRe('Python', '\\d(?:\\.\\d+)*')],
    ['FLINT', swRe('FLINT', null, true)],
    ['Arb', swRe('Arb')],
    ['NTL', swRe('NTL')],
    ['GMP', swRe('GMP|GNU Multiple Precision')],
    ['MPFR', swRe('MPFR')],
    ['polymake', swRe('polymake', null, true)],
    ['CoCoA', swRe('CoCoA', '\\d+(?:\\.\\d+)*')],
    ['Lean', /\bLean(?: ?4| ?3| theorem prover)\b|\bmathlib\b/],
    ['Coq', /\bCoq\b|\bRocq\b/],
    ['Isabelle', /\bIsabelle(?:\/HOL)?\b/],
    ['C/C++', /\bC\+\+|\b(?:written|implemented|code) in C\b/]
  ];

  var CODE_HOSTS = /(plmlab\.[a-z.]+|forge\.[a-z0-9.-]+|gricad-gitlab\.[a-z.]+|huggingface\.co\/datasets|data\.mendeley\.com|dataverse\.[a-z.]+|github\.com|gitlab\.[a-z.]+|bitbucket\.org|codeberg\.org|sourceforge\.net|zenodo\.org|doi\.org\/10\.5281|softwareheritage\.org|swh:1:|figshare\.com|osf\.io|git\.[a-z0-9-]+\.[a-z]+)/i;

  function normUrl(u) {
    u = u.replace(/[)\].,;:'"”’>]+$/, '');
    // a word glued to the end of a URL by text extraction, e.g. ".../barThe"
    u = u.replace(/([a-z0-9])(The|This|These|It|Its|We|Our|In|For|See|All|And|Which|Where|Here|There)$/, '$1');
    return u.replace(/[)\].,;:'"”’>]+$/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  }

  function detect(doc) {
    doc.flat = doc.pages.map(flatten);
    // Where do the references start?
    for (var p = doc.flat.length - 1; p >= 0; p--) {
      var re = /\b(References|Bibliography|REFERENCES|BIBLIOGRAPHY)\b/g, m, last = null;
      while ((m = re.exec(doc.flat[p]))) last = m;
      if (last && p >= (doc.flat.length - 1) / 2) { doc.refStart = { page: p + 1, index: last.index }; break; }
    }
    var body = notInReferences(doc);
    var S = [];

    /* --- title and authors --- */
    var title = '', titleNote = '', authors = '', authorNote = '';
    if (doc.tex) {
      title = cleanTex(texArg(doc.tex, 'title')[0] || '');
      authors = texArg(doc.tex, 'author').map(cleanTex).filter(Boolean);
      authors = authors.length > 2 ? authors.slice(0, -1).join(', ') + ' and ' + authors[authors.length - 1] : authors.join(' and ');
      titleNote = 'From \\title in the LaTeX source.'; authorNote = 'From \\author in the LaTeX source.';
    } else if (doc.kind === 'pdf') {
      var mt = (doc.meta.title || '').replace(/\s*pdf(author|title|subject|keywords|creator)\s*=.*$/i, '').trim();
      if (!/\s/.test(mt) || /^[\w-]*\d+[\w-]*$/.test(mt)) mt = '';   // file names such as "Lucant2025-5"
      if (mt.length >= 8 && !/^(untitled|microsoft word|.*\.(tex|dvi|pdf|docx?))$/i.test(mt)) { title = mt; titleNote = 'From the PDF properties.'; }
      var guess = guessTitleAuthors(doc.firstPageLines);
      if (!title && guess.title) { title = guess.title; titleNote = 'Largest text on the first page; please check.'; }
      var ma = (doc.meta.author || '').replace(/pdf(author|title|subject|keywords|creator).*$/i, '').trim();
      if (/\d/.test(ma) || !/\s/.test(ma)) ma = '';   // "Silverman", "J.S. Mu127 uller", "MS"
      var count = function (a) { return a ? a.split(/\s*(?:,|\band\b|&|;)\s*/i).filter(Boolean).length : 0; };
      if (ma.length >= 3 && !/^(user|admin|author|unknown)$/i.test(ma) && count(ma) >= count(guess.authors)) { authors = ma.replace(/\s*;\s*/g, ', '); authorNote = 'From the PDF properties.'; }
      else if (guess.authors) { authors = guess.authors; authorNote = 'Text below the title on the first page; please check.'; }
    }
    if (title) S.push({ part: 'paper', field: 'Title of the paper', value: title, note: titleNote, apply: setMeta('title'), editable: true, target: 'meta.title' });
    if (/withheld|anonymous|anonymi[sz]ed|blind review/i.test(authors)) authors = '';   // anonymised submission
    if (authors) S.push({ part: 'paper', field: 'Author(s)', value: authors, note: authorNote, apply: setMeta('authors'), editable: true, target: 'meta.authors' });

    /* --- availability statements --- */
    var CODEISH = /\b(code|software|implementation|programs?|scripts?|data|repository|files?|package|library)\b/i;
    var avail = findAll(doc, new RegExp([
      '\\b(code|software|implementation|scripts?|programs?|data(?:set)?s?|computations?)\\b[^.]{0,90}\\b(is|are)\\s+(publicly\\s+|freely\\s+|also\\s+)?(available|accessible|archived|hosted|deposited)',
      '\\bcan be (found|downloaded|obtained|accessed) (at|from|in|on|via)\\s*:?\\s*(https?:|www\\.|\\[|the (GitHub|GitLab|repository|website|web ?page|homepage)|our (website|web ?page|homepage|repository|GitHub))',
      '\\bavailable (at|from|on|via) (https?:|github|gitlab|zenodo)'
    ].join('|'), 'i'), 10).filter(body).filter(function (h) { return CODEISH.test(h.sentence.text) || /https?:|github|gitlab|zenodo/i.test(h.sentence.text); });
    var availText = uniqueSentences(avail).slice(0, 2);

    /* --- code links --- */
    var urls = [];
    // Link targets stored in the PDF are exact; text found on the page is used for the rest
    var annotated = doc.links.map(function (l) { return normUrl(l.url); });
    doc.links.forEach(function (l) { urls.push({ url: l.url, page: l.page }); });
    findAll(doc, /\b(?:https?:\/\/|www\.)[^\s<>"“”]+|swh:1:[a-z]{3}:[0-9a-f]{40}/i, 200).forEach(function (h) {
      var u = normUrl(h.match[0]);
      var lu = u.toLowerCase();
      // the page text ran on past the end of a real link: keep the link
      var base = annotated.filter(function (a) { return a.length < u.length && lu.indexOf(a.toLowerCase()) === 0 && !/^\//.test(u.slice(a.length)); })[0];
      // the page text stops in the middle of a real link (broken across lines): skip it
      if (!base && annotated.some(function (a) { return a.length > u.length && a.toLowerCase().indexOf(lu) === 0; })) return;
      urls.push({ url: base || u, page: h.page });
    });
    var seen = {}, links = [];
    var PAPER_HOSTS = /arxiv\.org|eprint\.iacr\.org|doi\.org\/10\.(?!5281)|\bams\.org|springer|sciencedirect|elsevier|wiley|jstor|mathscinet|zbmath|msp\.org|numdam|projecteuclid|cambridge\.org/i;
    function addLink(raw, page, fromStatement, sentence) {
      var url = canonicalUrl(normUrl(raw.replace(/^www\./, 'https://www.')));
      if (!/^https?:\/\/[^\/]+\/\S+/.test(url) || PAPER_HOSTS.test(url)) return;   // bare host names, papers
      // a link cut short in the text: use the full link stored in the PDF
      var full = annotated.filter(function (a) {
        var ca = canonicalUrl(a);
        return ca.length > url.length && ca.toLowerCase().indexOf(url.toLowerCase()) === 0 && !/^[\/?#]/.test(ca.slice(url.length)) && !/\/$/.test(url);
      })[0];
      if (full) url = canonicalUrl(full);
      var key = url.toLowerCase().replace(/^https?:\/\//, '');
      // a Zenodo record and its DOI are the same thing; keep the DOI, which is the more permanent link
      var zen = /zenodo\.org\/records?\/(\d+)|10\.5281\/zenodo\.(\d+)/i.exec(url);
      if (zen) key = 'zenodo:' + (zen[1] || zen[2]);
      if (seen[key]) {
        if (fromStatement) { seen[key].statement = true; seen[key].sentence = sentence; }
        if (zen && zen[2] && !/doi\.org/i.test(seen[key].url)) seen[key].url = url;
        return;
      }
      seen[key] = { url: url, page: page, statement: !!fromStatement, sentence: sentence || '' };
      links.push(seen[key]);
    }
    availText.forEach(function (h) {
      (h.sentence.text.match(/\b(?:https?:\/\/|www\.)[^\s<>"“”]+/gi) || []).forEach(function (u) { addLink(u, h.page, true, h.sentence.text); });
    });
    urls.forEach(function (u) { if (CODE_HOSTS.test(u.url)) addLink(u.url, u.page, false); });
    // DOIs written as text, e.g. "under the DOI 10.5281/zenodo.10570227"
    findAll(doc, /(?:doi(?:\.org)?[:\/]?\s*)?\b(10\.5281\/zenodo\.\d+|10\.6084\/m9\.figshare\.\d+)/i, 20).forEach(function (h) {
      var isStmt = availText.some(function (a) { return a.sentence.text.indexOf(h.match[1]) >= 0; });
      addLink('https://doi.org/' + h.match[1], h.page, isStmt, isStmt ? h.sentence.text : '');
    });
    // drop links that are a prefix of a longer link (e.g. github.com/user when github.com/user/repo is present)
    links = links.filter(function (c) {
      return !links.some(function (d) { return d !== c && d.url.toLowerCase().indexOf(c.url.toLowerCase() + '/') === 0; });
    });

    // Is this the paper's own code, or a citation of someone else's? Decide from the context of the link.
    var surnames = authorSurnames(authors);
    var OURISH = /\b(our|we|us)\b|\bthis (paper|article|work|note)\b|\baccompany(ing)?\b|\bassociated (to|with) this\b|\bpresent (paper|article)\b/i;
    // references cited in a statement such as "our code is available at [BC26]" are the authors' own
    var citedOwn = {};
    availText.forEach(function (h) {
      if (!OURISH.test(h.sentence.text)) return;
      (h.sentence.text.match(/\[[^\]]{1,40}\]/g) || []).forEach(function (c) {
        c.slice(1, -1).split(/[;]/).forEach(function (part) { citedOwn[part.split(',')[0].trim().toLowerCase()] = true; });
      });
    });
    var titleWords = significantWords(title);
    links.forEach(function (c, k) {
      c.order = k;
      var ctx = linkContext(doc, c);
      c.inRefs = ctx.inRefs;
      var refCtx = ctx.inRefs ? ctx : linkContext(doc, { url: c.url, page: null }, true);
      var text = ctx.text;
      // a statement only counts if it is about the authors' own work (and does not credit someone else)
      var credits = /\b(rely|relies|relied|based|build|builds|built) (on|upon)\b|\bby [A-Z][a-zà-ÿ]+(?: [A-Z][a-zà-ÿ]+)?\b|\b(package|code|implementation) (of|from|by) (?:\[|[A-Z][a-zà-ÿ])/.test(c.sentence);
      var stmtOwn = c.statement && !credits && (OURISH.test(c.sentence) || !/\[[^\]]+\]|\bfrom\b/.test(c.sentence));
      var entryOwn = refCtx.inRefs && ((refCtx.label && citedOwn[refCtx.label.toLowerCase()]) ||
        (titleWords.length >= 3 && significantWords(refCtx.text).filter(function (w) { return titleWords.indexOf(w) >= 0; }).length >= Math.max(3, 0.6 * titleWords.length)));
      var byAccount = surnames.some(function (n) { return n.length >= 4 && (urlAccount(c.url) || '').toLowerCase().indexOf(n.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')) >= 0; });
      var ownCtx = stmtOwn || entryOwn ||
        (!ctx.inRefs && /\b(our|we)\b/i.test(text) && /\b(implementation|code|software|programs?|scripts?|repository|available|data|computations?)\b/i.test(text)) ||
        (ctx.inRefs && (/\b(this|the present) (paper|article|work)\b|\bassociated (to|with) this\b|\baccompan/i.test(text) ||
                        surnames.some(function (n) { return new RegExp('\\b' + n + '\\b', 'i').test(text); })));
      // the account the code lives in carries an author's name, e.g. github.com/ashallue/... for Shallue
      var own = ownCtx || byAccount;
      c.ownCtx = ownCtx; c.byAccount = byAccount;
      c.score = ownCtx ? 3 : byAccount ? 2.5 : ctx.inRefs ? 1 : 2;
      c.note = (c.page ? 'Link on p. ' + c.page + '. ' : '') +
        (own ? (ownCtx ? (ctx.inRefs ? 'Listed in the references as the authors\' own code.' : 'Mentioned as the authors\' own code or data.')
                                          : 'In the account of one of the authors; check that it is the code for this paper.')
             : ctx.inRefs ? 'In the references: probably a citation of other work.' : 'Mentioned in the text; may be other work the paper uses.');
    });
    links.sort(function (x, y) { return y.score - x.score || x.order - y.order; });
    var anyOwn = links.some(function (c) { return c.ownCtx; });
    links.slice(0, 8).forEach(function (c, k) {
      S.push({ part: 'sources', field: 'Downloaded from', value: c.url, note: c.note,
               apply: addSource(), editable: true, target: 'source:' + c.url,
               // only links to code/data repositories (GitHub, GitLab, Zenodo, ...) are pre-ticked
               checked: CODE_HOSTS.test(c.url) && (c.ownCtx || (!anyOwn && k === 0 && c.score === 2)) });
    });
    if (links.some(function (c) { return c.score >= 2 && CODE_HOSTS.test(c.url); })) {
      S.push({ part: 'files', field: 'Files provided', value: 'Source Code', note: 'The paper links to a code repository.', apply: setFile('source'), checked: false, target: 'files.source' });
    }

    /* --- availability and license statements --- */
    if (availText.length) {
      S.push({ part: 'install', field: 'Availability', value: 'The paper states: ' + availText.map(quote).join(' '), evidence: availText, apply: addRowText('install', 'Availability'), checked: false });
    }
    var lic = findAll(doc, /\b(GNU (General )?Public License|GPL(v?\d)?|MIT [Ll]icen[cs]e|BSD[- ]licen[cs]e|Apache [Ll]icen[cs]e|Creative Commons|CC[- ]BY(-SA)?(?: \d\.\d)?)\b/, 5).filter(body);
    if (lic.length) {
      var l0 = uniqueSentences(lic).slice(0, 1);
      S.push({ part: 'install', field: 'License', value: 'The paper mentions a license: ' + l0.map(quote).join(' '), evidence: l0, apply: addRowText('install', 'License'), checked: false });
    }

    /* --- software and versions --- */
    var sw = [];
    SOFTWARE.forEach(function (entry) {
      var hits = findAll(doc, entry[1], 30).filter(body);
      if (!hits.length) return;
      var version = '';
      var ver = function (h) { return h.match[1] || h.match[2] || ''; };
      hits.some(function (h) { if (ver(h)) { version = ver(h); return true; } return false; });
      var vhit = hits.filter(ver)[0] || hits[0];
      sw.push({ name: entry[0], version: version, hit: vhit, count: hits.length });
    });
    if (sw.length) {
      var withV = sw.filter(function (x) { return x.version; });
      var without = sw.filter(function (x) { return !x.version && !/^(C\/C\+\+|Lean|Coq|Isabelle)$/.test(x.name); });
      var txt = 'The paper mentions ' + listJoin(sw.map(function (x) { return x.name + (x.version ? ' ' + x.version : ''); })) + '.';
      S.push({ part: 'setup', field: 'Specification of OS/software used', value: txt,
               evidence: withV.map(function (x) { return x.hit; }).slice(0, 4), apply: addRowText('setup', 'Specification of OS/software used'), checked: true });
      if (without.length) S.push({ part: 'setup', field: 'Specification of OS/software used', remark: true,
               value: 'No version number found for ' + listJoin(without.map(function (x) { return x.name; })) + '.' });
    }

    /* --- hardware and running times --- */
    var used = {};
    hardware(doc, body, S, used, 'Specification of CPU',
      /\b(Intel|AMD|Xeon|Core[ -]?i[3579]|EPYC|Ryzen|Opteron|Threadripper|Apple M[1-4]|ARM(?:v\d)?|POWER\d|\d+(?:\.\d+)?\s?GHz|\d+[- ]core|MacBook(?: Pro| Air)?|iMac|Mac (?:mini|Studio|Pro)|(?:desktop|laptop) (?:computer|machine|workstation|PC)|workstation|compute (?:cluster|server|node)|(?:GPU|CPU) nodes?|NVIDIA [A-Z]?\d+)\b/,
      'No CPU found in the paper.');
    hardware(doc, body, S, used, 'Specification of Memory',
      /\b\d+(?:\.\d+)?\s?(?:GB|GiB|TB|TiB|MB)\b[^.]{0,40}\b(RAM|memory)\b|\b(RAM|memory)\b[^.]{0,40}\b\d+(?:\.\d+)?\s?(?:GB|GiB|TB|TiB)\b/i,
      'No amount of memory found in the paper.');
    var os = findAll(doc, /\b(Ubuntu|Debian|Fedora|CentOS|Red Hat|Rocky Linux|Arch Linux|macOS|Mac OS X?|Windows (?:10|11)|Linux)\b/, 10).filter(body);
    sentenceSuggestion(S, used, uniqueSentences(os).slice(0, 2), 'Specification of OS/software used', 'Operating system: ', false);
    var times = findAll(doc, /\b\d+(?:[.,]\d+)?\s?(?:CPU[- ]|core[- ])?(?:seconds|secs?|minutes|mins?|hours|hrs?|days|weeks|months|years)\b/i, 80)
      .filter(body)
      .filter(function (h) { return /\b(took|takes|taking|time|timings?|ran|runs?|running|computation|computing|CPU|wall)\b/i.test(h.sentence.text); });
    sentenceSuggestion(S, used, uniqueSentences(times).slice(0, 3), 'Running times', 'The paper reports running times: ', false);

    /* --- AI use --- */
    var ai = findAll(doc, /\b(ChatGPT|GPT-?\d(\.\d)?o?|large language models?|LLMs?|Copilot|Claude|Gemini|generative AI|AI[- ](tools?|assistants?|models?|generated)|artificial intelligence)\b/i, 10).filter(body);
    var aiu = uniqueSentences(ai).slice(0, 2);
    if (aiu.length) {
      S.push({ part: 'ai', field: 'Disclosure of AI use', value: 'The paper mentions AI: ' + aiu.map(quote).join(' '), evidence: aiu, apply: addRowText('ai', 'Disclosure of AI use'), checked: false });
    } else {
      S.push({ part: 'ai', field: 'Disclosure of AI use', remark: true, value: 'No statement about the use of AI found in the paper (searched for terms such as “AI”, “LLM” or “ChatGPT”).' });
    }

    return S;
  }

  // The sentence (or reference entry) a link appears in, and whether that is in the bibliography
  function linkContext(doc, link, refsOnly) {
    var core = link.url.replace(/^https?:\/\/(www\.)?/i, '').replace(/^doi\.org\//i, '').slice(0, 24).toLowerCase();
    for (var p = 0; p < doc.flat.length; p++) {
      if (link.page && doc.kind === 'pdf' && p !== link.page - 1) continue;
      var i = doc.flat[p].toLowerCase().indexOf(core);
      if (refsOnly && doc.refStart != null) {
        while (i >= 0 && !(p + 1 > doc.refStart.page || (p + 1 === doc.refStart.page && i > doc.refStart.index))) i = doc.flat[p].toLowerCase().indexOf(core, i + 1);
      } else if (refsOnly) i = -1;
      if (i < 0) continue;
      var inRefs = doc.refStart != null && (p + 1 > doc.refStart.page || (p + 1 === doc.refStart.page && i > doc.refStart.index));
      // in the bibliography a "sentence" is the reference entry: from the previous [n] up to the link
      var text;
      if (inRefs) {
        // the entry starts at the last "[12]", "[BC26]" or "12." before the link
        var from = Math.max(0, i - 400), before = doc.flat[p].slice(from, i), re = /\[[\w+.:-]{1,12}\]\s|(?:^|\s)\d{1,3}\.\s+(?=[A-ZÀ-Ý])/g, m, last = 0, label = '';
        while ((m = re.exec(before))) { last = m.index; label = m[0].replace(/[\[\]\s.]/g, ''); }
        text = doc.flat[p].slice(from + last, i + core.length);
        return { text: text, inRefs: inRefs, label: label };
      } else {
        text = sentenceAround(doc.flat[p], i, core.length).text;
      }
      return { text: text, inRefs: inRefs };
    }
    return { text: '', inRefs: false };
  }

  function urlAccount(url) {
    var m = /^(?:https?:\/\/)?(?:www\.)?(?:github\.com|gitlab\.[a-z.]+|bitbucket\.org|codeberg\.org)\/([^\/]+)/i.exec(url) || /^(?:https?:\/\/)?([\w-]+)\.github\.io/i.exec(url);
    return m ? m[1] : '';
  }

  // GitHub/GitLab/... links to a file, folder or issue: the repository itself is what a reviewer downloads
  function canonicalUrl(url) {
    var m = /^(https?:\/\/(?:www\.)?(?:github\.com|codeberg\.org|bitbucket\.org)\/[^\/\s]+\/[^\/\s#?]+)/i.exec(url);
    if (m) return m[1].replace(/\.git$/, '');
    var g = /^(https?:\/\/[^\/]*gitlab[^\/]*\/.+?)\/-\//i.exec(url) || /^(https?:\/\/(?:plmlab|forge)[^\/]*\/.+?)\/-\//i.exec(url);
    if (g) return g[1];
    return url;
  }
  function significantWords(t) {
    return (String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z]{4,}/g) || [])
      .filter(function (w, i, a) { return a.indexOf(w) === i && !/^(with|from|that|this|their|over|into|between|using|some|for)$/.test(w); });
  }

  var PARTICLES = /^(van|von|de|der|den|du|da|di|del|della|des|la|le|ten|ter|zu|dos|das)$/i;
  function authorSurnames(authors) {
    return String(authors || '').split(/\s*(?:,|\band\b|&)\s*/i).map(function (n) {
      var w = n.trim().split(/\s+/).filter(function (x) { return x && !PARTICLES.test(x); });
      return (w[w.length - 1] || '').replace(/[^\wÀ-ÿ-]/g, '');
    }).filter(function (n) { return n.length >= 3; });
  }

  var THANKS = /\b(thank|thanks|grateful|gratitude|acknowledge|funded|funding|donation|supported by|grant)\b/i;
  function hardware(doc, body, S, used, row, re, missing) {
    var hits = findAll(doc, re, 20).filter(body).filter(function (h) { return !THANKS.test(h.sentence.text); });
    var u = uniqueSentences(hits).slice(0, 2);
    if (u.length) sentenceSuggestion(S, used, u, row, 'The paper states: ', true);
    else S.push({ part: 'setup', field: row, remark: true, value: missing + ' It may be mentioned in the repository.' });
  }

  // Quote sentences for a row of part 8, skipping sentences already quoted for an earlier row
  function sentenceSuggestion(S, used, hits, row, prefix, checked) {
    if (!hits.length) return;
    var fresh = hits.filter(function (h) { return !used[h.sentence.text]; });
    var earlier = hits.filter(function (h) { return used[h.sentence.text]; }).map(function (h) { return used[h.sentence.text]; });
    fresh.forEach(function (h) { used[h.sentence.text] = row; });
    if (fresh.length) S.push({ part: 'setup', field: row, value: prefix + fresh.map(quote).join(' '), evidence: fresh, apply: addRowText('setup', row), checked: checked });
    if (earlier.length) S.push({ part: 'setup', field: row, remark: true,
      value: 'Also mentioned in the sentence already quoted under “' + earlier.filter(function (x, i) { return earlier.indexOf(x) === i; }).join('”, “') + '”.' });
  }

  function uniqueSentences(hits) {
    var seen = {}, out = [];
    hits.forEach(function (h) { var k = h.sentence.text.toLowerCase(); if (!seen[k]) { seen[k] = true; out.push(h); } });
    return out;
  }

  function listJoin(a) {
    return a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
  }

  var SMALL_WORDS = /^(a|an|the|of|on|in|and|or|for|to|by|at|from|via|with|over|under|into|as|is|are|its)$/;

  // Is this text written in capitals (ignoring math such as "x13" or "p-")?
  function mostlyCaps(t) {
    var words = (t.match(/[A-Za-zÀ-ÿ]{3,}/g) || []).filter(function (w) { return !SMALL_WORDS.test(w); });
    if (!words.length) return false;
    var caps = words.filter(function (w) { return w === w.toUpperCase(); }).length;
    return caps / words.length >= 0.8;
  }
  var ACRONYMS = /^(LLL|MPC|SNARKS?|BSD|GRH|ERH|RSA|ECM|NFS|CM|RM|SIDH|CSIDH|SQISIGN|LMFDB|OEIS|GPU|CPU|FFT|NTRU|LWE|SVP|CVP|PIP|ABC|AGM|GCD|LCM|CRT|QR|II|III|IV|VI|VII|VIII|IX|XI|XII)$/;
  function titleCase(t) {
    return t.split(' ').map(function (w, k) {
      return w.split(/([-–—])/).map(function (part, j) {
        if (/^[-–—]$/.test(part)) return part;
        if (ACRONYMS.test(part.replace(/[^A-Z]/g, '')) && part === part.toUpperCase() && /^[A-Z]+[:.,;]?$/.test(part)) return part;
        if (part === 'A' && k > 0) return 'a';
        if (part.length < 2 || part !== part.toUpperCase() || /\d/.test(part) || !/[A-ZÀ-Ý]/.test(part)) return part;
        var low = part.toLowerCase();
        if ((k > 0 || j > 0) && SMALL_WORDS.test(low)) return low;
        return low.charAt(0).toUpperCase() + low.slice(1);
      }).join('');
    }).join(' ');
  }
  function nameCase(t) {
    var out = titleCase(t).replace(/(^|\s)And(\s)/g, '$1and$2');
    // particles in surnames: "Wessel Van Woerden" -> "Wessel van Woerden"
    return out.replace(/([A-Za-zÀ-ÿ.]\s+)(Van|Von|De|Der|Den|Du|Da|Di|Del|Della|Des|La|Le|Ten|Ter|Zu|I|Y)(?=\s+[A-ZÀ-Ý][a-zà-ÿ])/g, function (m, a, p) { return a + p.toLowerCase(); });
  }

  var STAMP = /submitted to|\bversion \d+\s*-|\b\d{1,2}:\d{2}:\d{2}\b|^arxiv:|preprint submitted/i;
  function guessTitleAuthors(lines) {
    if (!lines || !lines.length) return {};
    var top = lines.slice(0, 40).filter(function (l) { return !STAMP.test(l.text); });
    var sizes = top.filter(function (l) { return /[a-z]{3}/i.test(l.text) && l.text.length > 3; }).map(function (l) { return l.size; });
    if (!sizes.length) return {};
    var max = Math.max.apply(null, sizes);
    var idx = top.findIndex(function (l) { return l.size >= max - 0.3 && /[a-z]{3}/i.test(l.text); });
    // title: consecutive lines in the same font and size, without a large gap between them
    var titleLines = [top[idx].text], i = idx + 1;
    for (; i < top.length; i++) {
      var l = top[i], p = top[i - 1];
      var formula = !/[A-Za-z]{3,}/.test(l.text);
      if (Math.abs(p.y - l.y) > 1.9 * max) break;
      if (!formula && (l.size < max - 0.6 || l.font !== top[idx].font)) break;
      titleLines.push(l.text);
    }
    var title = titleLines.join(' ').replace(/\s+/g, ' ').trim();
    // authors: the next line(s) that look like a list of names, possibly continued on the next line
    var authors = '';
    var NAME = "[A-ZÀ-Ý][\\w.'’\\-À-ÿ]*";
    var NAMES = new RegExp('^(?:(?:and|&)\\s+)?' + NAME + '(\\s+' + NAME + ')+(\\s*(,|\\band\\b|&)\\s*(?:and\\s+)?' + NAME + '(\\s+' + NAME + ')*)*\\s*,?$', 'i');
    for (var j = i; j < Math.min(top.length, i + 4); j++) {
      var t = top[j].text.replace(/[\d*†‡§¶]+/g, '').trim();
      if (/^(abstract|introduction|1\.?\s)/i.test(t)) break;
      if (/@|universit|institut|department|college|school|laborator|\d{4}/i.test(t)) continue;
      if (NAMES.test(t) && /[A-Z]/.test(t) && t.length < 200) {
        authors = t;
        // continuation: "A, B, C," / "AND D"
        while (j + 1 < top.length && (/,$/.test(authors) || /^(and|&)\s/i.test(top[j + 1].text)) &&
               NAMES.test(top[j + 1].text.replace(/[\d*†‡§¶]+/g, '').trim())) {
          j++;
          authors += ' ' + top[j].text.replace(/[\d*†‡§¶]+/g, '').trim();
        }
        authors = authors.replace(/^(and|&)\s+/i, '').replace(/\s*,\s*$/, '').replace(/\s*&\s*/g, ' and ').replace(/,\s*and\s+/i, ' and ').replace(/\s+/g, ' ');
        break;
      }
    }
    if (/^(\d+\.?\s*)?(introduction|abstract)\b/i.test(title) || title.length > 250) title = '';   // body text, not a title
    if (mostlyCaps(title)) title = titleCase(title);
    if (mostlyCaps(authors)) authors = nameCase(authors);
    return { title: title.length >= 8 ? title : '', authors: authors };
  }

  /* ------------------------------------------------------------------ *
   *  Applying suggestions                                               *
   * ------------------------------------------------------------------ */

  function appendText(old, add) {
    old = String(old || '').trim();
    if (!old) return add;
    if (old.indexOf(add) >= 0) return old;
    return old + '\n\n' + add;
  }
  function setMeta(key) { return function (s, value) { s.meta[key] = value; }; }
  function setFile(key) { return function (s) { s.files[key] = true; }; }
  function addSource() {
    return function (s, url) {
      url = url.trim();
      if (!url) return;
      if (s.sources.some(function (x) { return x.url.trim() === url; })) return;
      var empty = s.sources.filter(function (x) { return !x.url.trim(); })[0];
      if (empty) empty.url = url;
      else s.sources.push({ id: window.ReviewSheet.uid(), label: '', version: '', url: url });
    };
  }
  function addRowText(sec, label) {
    return function (s, value) { var r = window.ReviewSheet.ensureRow(sec, label); r.text = appendText(r.text, value); };
  }


  // Would applying this suggestion replace something the reviewer already wrote?
  function conflict(s, sug) {
    if (sug.target === 'meta.title') return s.meta.title.trim() && s.meta.title.trim() !== sug.value ? s.meta.title : '';
    if (sug.target === 'meta.authors') return s.meta.authors.trim() && s.meta.authors.trim() !== sug.value ? s.meta.authors : '';
    return '';
  }

  /* ------------------------------------------------------------------ *
   *  Dialog                                                             *
   * ------------------------------------------------------------------ */

  var PART_TITLES = {
    paper: 'Part 1 · The paper', files: 'Part 2 · Files provided', sources: 'Part 4 · Version reviewed',
    install: 'Part 6 · Reproducibility (Installation)', setup: 'Part 8 · Records of setup', ai: 'Part 12 · Use of AI'
  };
  var PART_ORDER = ['paper', 'files', 'sources', 'install', 'setup', 'ai'];

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }

  var overlay = null, lastFocus = null, suggestions = [];

  function open() {
    lastFocus = document.activeElement;
    if (!overlay) build();
    overlay.classList.remove('pi-mode-other');
    overlay.querySelector('#pi-title').textContent = 'Fill in from the paper';
    showStep('pick');
    overlay.hidden = false;
    document.body.classList.add('modal-open');
    setTimeout(function () { overlay.querySelector('.pi-pick-btn').focus(); }, 30);
  }

  function close() {
    if (!overlay) return;
    overlay.hidden = true;
    document.body.classList.remove('modal-open');
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  function build() {
    overlay = document.createElement('div');
    overlay.className = 'pi-overlay';
    overlay.hidden = true;
    overlay.innerHTML =
      '<div class="pi-dialog" role="dialog" aria-modal="true" aria-labelledby="pi-title">' +
        '<div class="pi-head"><h2 id="pi-title">Fill in from the paper</h2>' +
        '<button type="button" class="icon-btn pi-close" aria-label="Close"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button></div>' +
        '<div class="pi-step" data-step="pick">' +
          '<div class="pi-drop" tabindex="-1">' +
            '<p class="pi-drop-main">Drop the paper here, or</p>' +
            '<button type="button" class="btn btn-primary pi-pick-btn">Choose a file…</button>' +
            '<p class="pi-drop-sub">PDF, or the LaTeX source (.tex). The file is read on your own computer and is <b>not uploaded</b> anywhere.</p>' +
          '</div>' +
          '<p class="pi-explain">The sheet looks for factual information: the title and authors, links to code repositories, statements about availability and licenses, the software, versions and hardware the authors mention, running times, and whether the use of AI is disclosed. You then choose what to fill in. Your own assessments (the role of the code, installing and running it, correctness, readability) are never filled in. Detection is based on simple pattern matching, so always check the result.</p>' +
          '<input type="file" class="pi-file" accept=".pdf,.tex,.txt,application/pdf,text/plain" hidden>' +
        '</div>' +
        '<div class="pi-step" data-step="busy" hidden><div class="pi-spinner" aria-hidden="true"></div><p class="pi-status" aria-live="polite">Reading the paper…</p></div>' +
        '<div class="pi-step" data-step="review" hidden>' +
          '<p class="pi-summary"></p>' +
          '<div class="pi-list"></div>' +
        '</div>' +
        '<div class="pi-foot" hidden>' +
          '<button type="button" class="btn btn-ghost pi-back">Choose another file</button>' +
          '<span class="pi-foot-spacer"></span>' +
          '<button type="button" class="btn btn-ghost pi-cancel">Cancel</button>' +
          '<button type="button" class="btn btn-primary pi-apply">Fill in</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);

    var fileInput = overlay.querySelector('.pi-file');
    overlay.querySelector('.pi-pick-btn').addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', function () { var f = fileInput.files[0]; fileInput.value = ''; if (f) handleFile(f); });
    overlay.querySelector('.pi-close').addEventListener('click', close);
    overlay.querySelector('.pi-cancel').addEventListener('click', close);
    overlay.querySelector('.pi-back').addEventListener('click', function () { showStep('pick'); });
    overlay.querySelector('.pi-apply').addEventListener('click', apply);
    overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) close(); });
    overlay.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
      if (e.key === 'Tab') trapFocus(e);
    });
    var drop = overlay.querySelector('.pi-drop');
    ['dragenter', 'dragover'].forEach(function (ev) {
      drop.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); drop.classList.add('over'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      drop.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); drop.classList.remove('over'); });
    });
    drop.addEventListener('drop', function (e) {
      var f = e.dataTransfer && e.dataTransfer.files[0];
      if (f) handleFile(f);
    });
    overlay.querySelector('.pi-list').addEventListener('change', updateCount);
    // editing a suggested value: keep it, and tick the item
    overlay.querySelector('.pi-list').addEventListener('input', function (e) {
      var ed = e.target.closest('.pi-edit');
      if (!ed) return;
      suggestions[+ed.dataset.edit].value = ed.value;
      var cb = ed.closest('.pi-item').querySelector('input[type=checkbox]');
      if (!cb.checked) { cb.checked = true; updateCount(); }
    });
    // clicking into the text field should not toggle the checkbox
    overlay.querySelector('.pi-list').addEventListener('click', function (e) { if (e.target.closest('.pi-edit')) e.preventDefault(); });
  }

  function trapFocus(e) {
    var f = Array.prototype.filter.call(overlay.querySelectorAll('button, input, [tabindex="0"]'), function (el) { return el.offsetParent !== null && !el.disabled; });
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  function showStep(step) {
    overlay.querySelectorAll('.pi-step').forEach(function (el) { el.hidden = el.dataset.step !== step; });
    overlay.querySelector('.pi-foot').hidden = step !== 'review';
  }

  function setStatus(msg) { overlay.querySelector('.pi-status').textContent = msg; }

  function handleFile(file) {
    showStep('busy');
    setStatus('Reading ' + file.name + '…');
    var isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
    var isText = /\.(tex|txt)$/i.test(file.name) || /^text\//.test(file.type);
    var p;
    if (isPdf) p = readPdf(file, function (i, n) { setStatus('Reading page ' + i + ' of ' + n + '…'); });
    else if (isText) p = readTex(file);
    else p = Promise.reject(new Error('Please choose a PDF or a .tex file.'));
    p.then(function (doc) {
      if (!doc.pages.join('').trim()) throw new Error('No text found in this file. If it is a scanned PDF, try the LaTeX source instead.');
      setStatus('Looking for information…');
      suggestions = detect(doc);
      renderSuggestions(file, doc);
      showStep('review');
      overlay.querySelector('.pi-apply').focus();
    }).catch(function (err) {
      showStep('pick');
      window.ReviewSheet.toast((err && err.message) || 'Could not read this file.', true);
    });
  }

  function renderSuggestions(file, doc, sourceHtml) {
    var state = window.ReviewSheet.getState();
    var pages = doc && doc.kind === 'pdf' ? ' (' + doc.numPages + (doc.numPages === 1 ? ' page' : ' pages') + (doc.numPages > MAX_PAGES ? ', first ' + MAX_PAGES + ' read' : '') + ')' : '';
    var nSug = suggestions.filter(function (x) { return !x.remark; }).length, nRem = suggestions.length - nSug;
    overlay.querySelector('.pi-summary').innerHTML = 'Found <b>' + nSug + '</b> suggestion' + (nSug === 1 ? '' : 's') + (nRem ? ' and ' + nRem + ' remark' + (nRem === 1 ? '' : 's') : '') +
      (sourceHtml ? ' ' + sourceHtml : ' in <b>' + esc(file.name) + '</b>' + esc(pages)) +
      '. Tick what you want to fill in. Text is added below anything you already wrote; nothing is deleted. Remarks (ⓘ) are for your information only.';
    var html = '';
    PART_ORDER.forEach(function (part) {
      var items = suggestions.map(function (s, i) { s.index = i; return s; }).filter(function (s) { return s.part === part; });
      if (!items.length) return;
      html += '<section class="pi-group"><h3>' + esc(PART_TITLES[part]) + '</h3>';
      items.forEach(function (s) {
        if (s.remark) {
          html += '<div class="pi-remark"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 7v4.2M8 4.8v.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>' +
            '<span><span class="pi-field">' + esc(s.field) + '</span> ' + esc(s.value) + '</span></div>';
          return;
        }
        var c = conflict(state, s);
        var checked = s.checked === false ? false : !c;
        html += '<label class="pi-item">' +
          '<input type="checkbox" data-i="' + s.index + '"' + (checked ? ' checked' : '') + '>' +
          '<span class="check-box" aria-hidden="true"></span>' +
          '<span class="pi-item-body"><span class="pi-field">' + esc(s.field) + '</span>' +
          (s.editable
            ? '<input type="text" class="pi-edit" data-edit="' + s.index + '" value="' + esc(s.value) + '" aria-label="' + esc(s.field) + '" spellcheck="false">'
            : '<span class="pi-value">' + esc(s.value) + '</span>') +
          (c ? '<span class="pi-warn">Replaces: ' + esc(c) + '</span>' : '') +
          (s.note ? '<span class="pi-note">' + esc(s.note) + '</span>' : '') +
          (s.evidence && s.evidence.length && !/^The paper (states|mentions|reports)/.test(s.value) ? s.evidence.map(evidenceHtml).join('') : '') +
          '</span></label>';
      });
      html += '</section>';
    });
    overlay.querySelector('.pi-list').innerHTML = html || '<p class="pi-empty">Nothing was found. The file may not contain selectable text.</p>';
    updateCount();
  }

  function evidenceHtml(h) {
    var t = h.sentence.text, a = h.sentence.matchStart, b = h.sentence.matchEnd;
    return '<span class="pi-evidence">' + (h.page ? '<span class="pi-page">p. ' + h.page + '</span>' : '') +
      esc(t.slice(0, a)) + '<mark>' + esc(t.slice(a, b)) + '</mark>' + esc(t.slice(b)) + '</span>';
  }

  function updateCount() {
    var n = overlay.querySelectorAll('.pi-list input[type=checkbox]:checked').length;
    var btn = overlay.querySelector('.pi-apply');
    btn.textContent = n ? 'Fill in ' + n + ' item' + (n === 1 ? '' : 's') : 'Fill in';
    btn.disabled = n === 0;
  }

  function apply() {
    var chosen = Array.prototype.map.call(overlay.querySelectorAll('.pi-list input[type=checkbox]:checked'), function (cb) { return suggestions[+cb.dataset.i]; });
    if (!chosen.length) return;
    window.ReviewSheet.update(function (s) {
      chosen.forEach(function (sug) { sug.apply(s, sug.value); });
    }, 'Filled in ' + chosen.length + ' item' + (chosen.length === 1 ? '' : 's') + ' from the paper. Please check them: automatic detection can be wrong.');
    close();
  }

  // Show suggestions produced elsewhere (e.g. the repository check) in the same dialog.
  // `work` is a promise for { suggestions, sourceHtml }.
  function showExternal(title, busyText, work) {
    lastFocus = document.activeElement;
    if (!overlay) build();
    overlay.classList.add('pi-mode-other');
    overlay.querySelector('#pi-title').textContent = title;
    showStep('busy');
    setStatus(busyText);
    overlay.hidden = false;
    document.body.classList.add('modal-open');
    return work.then(function (res) {
      suggestions = res.suggestions;
      renderSuggestions(null, null, res.sourceHtml);
      showStep('review');
      overlay.querySelector('.pi-apply').focus();
    }).catch(function (err) {
      close();
      window.ReviewSheet.toast((err && err.message) || 'Something went wrong.', true);
    });
  }

  window.PaperImport = {
    open: open, showExternal: showExternal,
    helpers: { addRowText: addRowText, setFile: setFile, appendText: appendText, esc: esc },
    _detect: detect, _readPdf: readPdf, _readTex: readTex
  };
})();
