/*
 * Check the repositories in Part 4 online.
 *
 * For links to GitHub, GitLab (gitlab.com and self-hosted GitLab instances such as gitlab.inria.fr
 * or plmlab.math.cnrs.fr) and Zenodo, the public APIs of those sites are asked for factual
 * information: license, Readme, latest release and commit, DOI, which kinds of files the
 * repository contains, and whether it runs automated tests. The results are shown as suggestions
 * in the same dialog as "Fill in from the paper"; nothing is filled in without the reviewer
 * ticking it.
 *
 * Privacy: only the repository address is sent, to the site that hosts the repository.
 */
(function () {
  'use strict';

  var H = function () { return window.PaperImport.helpers; };
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  function fmtDate(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return '';
    return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
  }

  /* ------------------------------------------------------------------ *
   *  Recognising repositories                                           *
   * ------------------------------------------------------------------ */

  function parseRepo(url) {
    url = String(url || '').trim();
    var m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^\/\s]+)\/([^\/\s#?]+)/i.exec(url);
    if (m) return { kind: 'github', owner: m[1], repo: m[2].replace(/\.git$/, ''), url: 'https://github.com/' + m[1] + '/' + m[2].replace(/\.git$/, '') };
    m = /10\.5281\/zenodo\.(\d+)|zenodo\.org\/(?:records?|doi\/10\.5281\/zenodo\.)\/?(\d+)/i.exec(url);
    if (m) return { kind: 'zenodo', id: m[1] || m[2], url: 'https://doi.org/10.5281/zenodo.' + (m[1] || m[2]) };
    m = /^(?:https?:\/\/)?([^\/\s]*(?:gitlab|plmlab|forge)[^\/\s]*)\/([^\s#?]+?)(?:\/-\/.*|\.git)?\/?$/i.exec(url);
    if (m) return { kind: 'gitlab', host: m[1], path: m[2], url: 'https://' + m[1] + '/' + m[2] };
    return null;
  }

  function getJson(url) {
    return fetch(url, { headers: { Accept: 'application/json' } }).then(function (r) {
      if (r.status === 404) return null;
      if (r.status === 429 || (r.status === 403 && r.headers.get('X-RateLimit-Remaining') === '0')) {
        var e = new Error('rate'); e.rate = true; throw e;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  var opt = function (p) { return p.catch(function (e) { if (e && e.rate) throw e; return null; }); };

  /* ------------------------------------------------------------------ *
   *  Collecting facts                                                   *
   * ------------------------------------------------------------------ */

  // Normalised result: { host, url, license, licenseFile, readme, readmeText, release, commit, updated,
  //                      archived, files: [names in the root], ci, doi, citation, description }

  function github(r) {
    var api = 'https://api.github.com/repos/' + r.owner + '/' + r.repo;
    return getJson(api).then(function (info) {
      if (!info) throw new Error('The repository ' + r.url + ' was not found on GitHub. It may be private, or the link may be mistyped.');
      var branch = info.default_branch || 'main';
      // GitHub allows 60 unauthenticated requests per hour, so only ask for what is needed.
      return Promise.all([
        opt(getJson(api + '/releases/latest')),
        opt(getJson(api + '/commits/' + encodeURIComponent(branch))),
        opt(getJson(api + '/contents'))
      ]).then(function (res) {
        var rel = res[0], commit = res[1], root = res[2] || [];
        var names = Array.isArray(root) ? root.map(function (f) { return f.name + (f.type === 'dir' ? '/' : ''); }) : [];
        var none = Promise.resolve(null);
        return Promise.all([
          names.some(function (n) { return /^readme/i.test(n); }) ? opt(getJson(api + '/readme')) : none,
          rel ? none : opt(getJson(api + '/tags?per_page=1')),
          names.indexOf('.github/') >= 0 ? opt(getJson(api + '/contents/.github/workflows')) : none
        ]).then(function (more) {
          var readme = more[0], tags = more[1], wf = more[2];
          var text = '';
          try { if (readme && readme.content) text = decodeURIComponent(escape(atob(readme.content.replace(/\s/g, '')))); } catch (e) { /* ignore */ }
          return {
            host: 'GitHub', url: info.html_url || r.url, moved: movedTo(r.url, info.html_url), description: info.description || '',
            license: info.license && info.license.spdx_id && info.license.spdx_id !== 'NOASSERTION' ? info.license.name + ' (' + info.license.spdx_id + ')' : '',
            licenseFile: names.some(function (n) { return /^(licen[cs]e|copying)/i.test(n); }),
            readme: readme ? readme.name : '', readmeText: text,
            release: rel ? { name: rel.tag_name, date: rel.published_at } : (tags && tags[0] ? { name: tags[0].name } : null),
            commit: commit && commit.sha ? { id: commit.sha.slice(0, 7), date: commit.commit && commit.commit.committer && commit.commit.committer.date, branch: branch } : null,
            updated: info.pushed_at, archived: !!info.archived, files: names,
            ci: (Array.isArray(wf) && wf.length ? 'GitHub Actions' : '') || ciFromFiles(names)
          };
        });
      });
    });
  }

  function gitlab(r) {
    var api = 'https://' + r.host + '/api/v4/projects/' + encodeURIComponent(r.path);
    return getJson(api + '?license=true').then(function (info) {
      if (!info) throw new Error('The repository ' + r.url + ' was not found. It may be private, or the link may be mistyped.');
      var branch = info.default_branch || 'main';
      return Promise.all([
        opt(getJson(api + '/repository/tree?per_page=100')),
        opt(getJson(api + '/releases?per_page=1')),
        opt(getJson(api + '/repository/tags?per_page=1')),
        opt(getJson(api + '/repository/commits/' + encodeURIComponent(branch)))
      ]).then(function (res) {
        var tree = res[0] || [], rels = res[1] || [], tags = res[2] || [], commit = res[3];
        var names = tree.map(function (f) { return f.name + (f.type === 'tree' ? '/' : ''); });
        var readme = (info.readme_url || '').split('/').pop() || (names.filter(function (n) { return /^readme/i.test(n); })[0] || '');
        return {
          host: r.host === 'gitlab.com' ? 'GitLab' : r.host, url: info.web_url || r.url, moved: movedTo(r.url, info.web_url), description: info.description || '',
          license: info.license && info.license.name ? info.license.name + (info.license.nickname ? ' (' + info.license.nickname + ')' : '') : '',
          licenseFile: names.some(function (n) { return /^(licen[cs]e|copying)/i.test(n); }),
          readme: readme, readmeText: '',
          release: rels[0] ? { name: rels[0].tag_name, date: rels[0].released_at } : (tags[0] ? { name: tags[0].name } : null),
          commit: commit && commit.id ? { id: commit.short_id || commit.id.slice(0, 8), date: commit.committed_date, branch: branch } : null,
          updated: info.last_activity_at, archived: !!info.archived, files: names,
          ci: names.indexOf('.gitlab-ci.yml') >= 0 ? 'GitLab CI' : ciFromFiles(names)
        };
      });
    }, function (e) {
      if (e && e.rate) throw e;
      throw new Error('Could not reach ' + r.host + '. The server may not allow checks from a web page; please check the repository by hand.');
    });
  }

  function zenodo(r) {
    return getJson('https://zenodo.org/api/records/' + r.id).then(function (rec) {
      if (!rec) throw new Error('Zenodo record ' + r.id + ' was not found.');
      var md = rec.metadata || {};
      var files = (rec.files || []).map(function (f) { return f.key || f.filename || ''; });
      var lic = md.license ? (md.license.title || String(md.license.id || '').toUpperCase()) : '';
      var related = (md.related_identifiers || []).filter(function (x) { return /github|gitlab/i.test(x.identifier || ''); }).map(function (x) { return x.identifier; });
      return {
        host: 'Zenodo', url: 'https://doi.org/' + (rec.doi || md.doi || ('10.5281/zenodo.' + r.id)), description: md.title || '',
        license: lic, licenseFile: false, readme: files.filter(function (n) { return /^readme/i.test(n); })[0] || '', readmeText: '',
        release: { name: md.version || '', date: md.publication_date }, commit: null,
        updated: md.publication_date, archived: true, files: files, ci: '',
        doi: rec.doi || md.doi || ('10.5281/zenodo.' + r.id), related: related, zenodo: true
      };
    }, function (e) {
      if (e && e.rate) throw e;
      throw new Error('Could not reach Zenodo. Please try again later or check the record by hand.');
    });
  }

  function movedTo(asked, actual) {
    if (!actual) return '';
    var norm = function (u) { return String(u).toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, ''); };
    return norm(asked) === norm(actual) ? '' : actual;
  }

  function ciFromFiles(names) {
    if (names.indexOf('.travis.yml') >= 0) return 'Travis CI';
    if (names.indexOf('.gitlab-ci.yml') >= 0) return 'GitLab CI';
    if (names.indexOf('.circleci/') >= 0) return 'CircleCI';
    return '';
  }

  /* ------------------------------------------------------------------ *
   *  Turning facts into suggestions                                     *
   * ------------------------------------------------------------------ */

  function addVersion(sourceId) {
    return function (s, value) {
      var src = s.sources.filter(function (x) { return x.id === sourceId; })[0];
      if (src) src.version = H().appendText(src.version, value);
    };
  }
  function addExtraFile(label) {
    return function (s) {
      if (s.extraFiles.some(function (x) { return x.label.toLowerCase() === label.toLowerCase(); })) {
        s.extraFiles.forEach(function (x) { if (x.label.toLowerCase() === label.toLowerCase()) x.checked = true; });
      } else {
        s.extraFiles.push({ id: window.ReviewSheet.uid(), label: label, checked: true });
      }
    };
  }

  // name: when the review lists several repositories, the name of this one, so that the text
  // written into Part 6 says which repository it is about.
  function suggestionsFor(src, f, name) {
    var S = [], h = H();
    var pre = name ? name + ': ' : '';
    var lc = function (t) { return name ? t.charAt(0).toLowerCase() + t.slice(1) : t; };

    // Part 4: version
    var v = [];
    if (f.zenodo) {
      if (f.release && f.release.name) v.push('Version ' + f.release.name + ' of the Zenodo record');
      else v.push('Zenodo record');
      if (f.release && f.release.date) v[v.length - 1] += ', published ' + fmtDate(f.release.date);
      v[v.length - 1] += ' (DOI ' + f.doi + ')';
    } else {
      if (f.release && f.release.name) v.push('Latest release ' + f.release.name + (f.release.date ? ' (' + fmtDate(f.release.date) + ')' : ''));
      if (f.commit) v.push('latest commit ' + f.commit.id + ' on ' + f.commit.branch + (f.commit.date ? ' (' + fmtDate(f.commit.date) + ')' : ''));
    }
    if (v.length) {
      var vt = v.join('; ') + '.';
      vt = vt.charAt(0).toUpperCase() + vt.slice(1);
      S.push({ part: 'sources', field: 'Version reviewed', value: vt, apply: addVersion(src.id), checked: !String(src.version || '').trim(),
               note: 'Check that this is the version you actually reviewed.' });
    }

    // Part 6: license, availability, readme, DOI
    if (f.license) S.push({ part: 'install', field: 'License', value: pre + lc('The ' + (f.zenodo ? 'record' : 'repository')) + ' is licensed under ' + (/licen[cs]e/i.test(f.license) ? 'the ' : '') + f.license + '.', apply: h.addRowText('install', 'License'), checked: true });
    else if (f.licenseFile) S.push({ part: 'install', field: 'License', value: pre + lc('The repository contains a license file, but ') + f.host + ' could not identify which license it is.', apply: h.addRowText('install', 'License'), checked: true });
    else S.push({ part: 'install', field: 'License', remark: true, value: 'No license found in the repository' + (f.zenodo ? ' record' : '') + '.' });

    var avail = pre + lc(f.zenodo
      ? 'Archived on Zenodo' + (f.release && f.release.date ? ' (published ' + fmtDate(f.release.date) + ')' : '') + '.'
      : 'Publicly available on ' + f.host + (f.updated ? '; last updated ' + fmtDate(f.updated) : '') + '.');
    if (f.archived && !f.zenodo) avail += ' The repository is archived (read-only).';
    S.push({ part: 'install', field: 'Availability', value: avail, apply: h.addRowText('install', 'Availability'), checked: true });

    if (f.readme) S.push({ part: 'install', field: 'Readme', value: pre + lc('The repository has a Readme (') + f.readme + ').', apply: h.addRowText('install', 'Readme'), checked: true });
    else if (!f.zenodo) S.push({ part: 'install', field: 'Readme', remark: true, value: 'No Readme found in the repository.' });

    var doi = f.zenodo ? f.doi : ((/10\.5281\/zenodo\.\d+/.exec(f.readmeText || '') || [])[0] || '');
    if (doi) S.push({ part: 'install', field: 'DOI', value: pre + lc(f.zenodo ? 'The code is archived with DOI ' : 'The Readme refers to the DOI ') + 'https://doi.org/' + doi + '.', apply: h.addRowText('install', 'DOI'), checked: true });

    // Part 2: what the repository contains (top level only)
    var names = f.files || [];
    var has = function (re) { return names.some(function (n) { return re.test(n); }); };
    if (names.length && !f.zenodo) S.push({ part: 'files', field: 'Files provided', value: 'Source Code', apply: h.setFile('source'), checked: true });
    if (has(/\.ipynb$/i) || has(/^notebooks?\/$/i)) S.push({ part: 'files', field: 'Files provided', value: 'Notebook', apply: h.setFile('notebook'), checked: true });
    if (has(/^examples?\/$/i) || has(/^examples?\./i)) S.push({ part: 'files', field: 'Files provided', value: 'Examples', apply: h.setFile('examples'), checked: true });
    if (has(/^(dockerfile|docker-compose\.ya?ml|\.devcontainer\/|containerfile)$/i)) S.push({ part: 'files', field: 'Files provided', value: 'Docker file/VM', apply: h.setFile('docker'), checked: true });
    if (has(/^(docs?|documentation)\/$/i)) S.push({ part: 'files', field: 'Files provided', value: 'Documentation', apply: h.setFile('documentation'), checked: true });
    if (has(/^(data|dataset|datasets|results)\/$/i)) S.push({ part: 'files', field: 'Files provided', value: 'Computed data', apply: h.setFile('data'), checked: false,
      note: 'The repository has a data or results folder.' });
    if (has(/^(tests?|spec|testing)\/$/i) || has(/^test_.*\.|_test\.|\.test\./i)) S.push({ part: 'files', field: 'Files provided', value: 'Test files', apply: addExtraFile('Test files'), checked: true });

    // Remarks
    if (f.moved) S.push({ part: 'sources', field: 'Moved', remark: true, value: 'The repository has moved to ' + f.moved + '. The old link still forwards there.' });
    if (f.ci) S.push({ part: 'install', field: 'Automated testing', remark: true, value: 'The repository runs automated tests or builds (' + f.ci + ').' });
    if (has(/^citation\.cff$/i)) S.push({ part: 'install', field: 'Citation', remark: true, value: 'The repository has a CITATION.cff file with citation information.' });
    if (f.related && f.related.length) S.push({ part: 'install', field: 'Related', remark: true, value: 'The Zenodo record refers to ' + f.related.join(', ') + '.' });
    return S;
  }

  /* ------------------------------------------------------------------ *
   *  Entry point                                                        *
   * ------------------------------------------------------------------ */

  function shortName(repo) {
    if (repo.kind === 'github') return repo.repo;
    if (repo.kind === 'zenodo') return 'Zenodo record ' + repo.id;
    return repo.path.split('/').pop();
  }

  // Check the repository of one entry in Part 4.
  function run(sourceId) {
    var state = window.ReviewSheet.getState();
    var src = state.sources.filter(function (x) { return x.id === sourceId; })[0] || state.sources[0];
    var url = src ? String(src.url || '').trim() : '';
    if (!url) { window.ReviewSheet.toast('First fill in where you downloaded the code from.', true); return; }
    var repo = parseRepo(url);
    if (!repo) { window.ReviewSheet.toast('Only links to GitHub, GitLab or Zenodo can be checked automatically.', true); return; }
    var several = state.sources.filter(function (x) { return String(x.url || '').trim(); }).length > 1;
    var name = several ? (String(src.label || '').trim() || shortName(repo)) : '';
    var host = repo.kind === 'github' ? 'GitHub' : repo.kind === 'zenodo' ? 'Zenodo' : repo.host;
    var p = repo.kind === 'github' ? github(repo) : repo.kind === 'zenodo' ? zenodo(repo) : gitlab(repo);
    var work = p.then(function (facts) {
      return { suggestions: suggestionsFor(src, facts, name), sourceHtml: 'for <b>' + H().esc(facts.url) + '</b>' };
    }, function (e) {
      if (e && e.rate) throw new Error('GitHub allows about 60 requests per hour without logging in, and that limit has been reached. Please try again later.');
      throw e;
    });
    window.PaperImport.showExternal('Check repository online', 'Asking ' + host + ' about ' + (name || 'the repository') + '…', work);
  }

  window.RepoCheck = { run: run, _parse: parseRepo, _suggestionsFor: suggestionsFor };
})();
