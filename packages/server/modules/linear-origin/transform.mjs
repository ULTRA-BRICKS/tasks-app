import { timingSafeEqual } from 'node:crypto';
import { normalize, stable, hash, images } from './rich-state.mjs';
import { createMigrationNotice, readMigrationNotice } from '../linear-live/migration-notice.mjs';
import { parseMarkdown } from '../../../generated/server-markdown.mjs';

function incrementCount(counts, key) {
  if (counts) counts.set(key, (counts.get(key) ?? 0) + 1);
}
function sourceAutolink(node, source, urls) {
  if (node.type !== 'link' || !urls.has(node.url)) return null;
  if (node.children?.length !== 1 || node.children[0].value !== node.url) return null;
  const token = source.slice(node.position?.start.offset, node.position?.end.offset);
  return token === node.url || token === '<' + node.url + '>' ? node.url : null;
}
function standaloneAutolinks(source, urls) {
  const counts = new Map();
  function visit(node) {
    const url = sourceAutolink(node, source, urls);
    if (url) incrementCount(counts, url);
    for (const child of node.children ?? []) visit(child);
  }
  visit(parseMarkdown(source));
  return counts;
}
function countNativeAutolink(node, state) {
  if (node?.type !== 'text' || !state.autolinks.has(node.text)) return;
  const links = (node.marks ?? []).filter((mark) => mark.type === 'link');
  if (links.length === 1 && links[0].attrs?.href === node.text)
    incrementCount(state.autolinkPairs, node.text);
}
function verifyStandaloneCounts(state, standalone) {
  const expected = new Map();
  for (const item of standalone) incrementCount(expected, item.sourceUrl);
  for (const [url, count] of state.autolinkPairs) {
    const autolinks = Math.min(count, state.autolinks.get(url) ?? 0);
    expected.set(url, expected.get(url) + autolinks);
  }
  if (stable(Object.fromEntries(state.business.byUrl)) !== stable(Object.fromEntries(expected)))
    throw Error('Standalone native AST replacement multiplicity mismatch');
}
/** Each operation owns its signed tuple rules; requests cannot reuse another request's authority. */
export function createOriginTransformer(options = {}) {
  if (Object.hasOwn(options, 'parserPath'))
    throw Error('The origin verifier is fixed by the release');
  const operation = () => createOriginOperation(options);
  return {
    transform: (input) => operation().transform(input),
    rewriteUrls: (text, urls, records, count) => {
      if (Object.keys(records ?? {}).length || text.includes('#tasks-linear-migration-v1.'))
        throw Error('Signed records require the pinned verified transform');
      const current = operation();
      const result = current.rewriteUrls(text, urls, records ?? {}, count);
      current.assertFinalText(result);
      return result;
    },
    summarizeAst: (ast) => operation().summarizeAst(ast),
    verifyAst: (actual, expected) => operation().verifyAst(actual, expected),
  };
}
function createOriginOperation(options) {
  const OLD = 'https://tasks-ultrabricks.vercel.app';
  const NEW = 'https://tasks.glide.vc';
  const PREFIX = '> **Managed in Tasks-app**';
  const RECORD = /#(tasks-linear-migration-v1\.[A-Za-z0-9.-]+)/g;
  const URL_TOKEN = /https?:\/\/[^\s<>"'`()[\]{}\\]+/gi;
  const deferredResources = new Set();
  const standaloneReissues = new Map();
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const tuple = (n) =>
    ['organizationId', 'sourceId', 'targetId', 'code']
      .map((k) => (k === 'code' ? n[k] : String(n[k]).toLowerCase()))
      .join('|');
  const sourceKey = (n) =>
    [n.organizationId, n.sourceId].map((v) => String(v).toLowerCase()).join('|');
  function canonicalTargets(input, allowed) {
    const targets = new Map(),
      sourceCodes = new Map();
    for (const row of input.canonicalIdentities ?? []) {
      if (!['organizationId', 'sourceId', 'targetId'].every((k) => UUID.test(row[k])))
        throw Error('Canonical source mapping has an invalid UUID');
      const key = sourceKey(row);
      if (targets.has(key)) throw Error('Canonical source mapping is ambiguous');
      sourceCodes.set(
        key,
        ['code', 'sourceCode']
          .filter((field) => Object.hasOwn(row, field))
          .map((field) => row[field]),
      );
      targets.set(
        key,
        Object.fromEntries(
          ['organizationId', 'sourceId', 'targetId'].map((k) => [k, row[k].toLowerCase()]),
        ),
      );
    }
    return (notice) => {
      const target = targets.get(sourceKey(notice));
      if (!target) throw Error('Canonical source mapping is absent');
      if (sourceCodes.get(sourceKey(notice)).some((code) => code !== notice.code))
        throw Error('Supplied source code differs from the verified signed marker');
      const canonical = { ...notice, ...target, appOrigin: NEW };
      // An already canonical retry is accepted only for an independently known
      // original source/code AND the current exact canonical target, after HMAC verification.
      const originalSource = [...allowed].some(
        (row) => sourceKey(row) === sourceKey(notice) && row.code === notice.code,
      );
      if (
        !allowed.some((row) => tuple(row) === tuple(notice)) &&
        !(originalSource && tuple(canonical) === tuple(notice))
      )
        throw Error('Notice lacks original tuple authority');
      return canonical;
    };
  }
  function tasksOrigin(url) {
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (url.hostname === new URL(OLD).hostname) return OLD;
    if (url.hostname === new URL(NEW).hostname) return NEW;
    return null;
  }
  function explicitMapping(text, urls) {
    try {
      const url = new URL(text),
        origin = tasksOrigin(url);
      return (
        !!origin &&
        !!(urls[origin + url.pathname] ?? (url.pathname === '/' ? urls[origin] : undefined))
      );
    } catch {
      return false;
    }
  }
  function tokenCandidate(token) {
    const signed = token.includes('#tasks-linear-migration-v1.');
    const raw = signed ? token.replace(/[.,;:]+$/, '') : token;
    for (const candidate of [raw, raw.replace(/[.,;:]+$/, '')]) {
      let parsed;
      try {
        parsed = new URL(candidate);
      } catch {
        continue;
      }
      if (!tasksOrigin(parsed)) continue;
      if (parsed.username || parsed.password) throw Error('Tasks URL must not contain credentials');
      return { raw: candidate, parsed, suffix: token.slice(candidate.length) };
    }
    return null;
  }
  function resolveToken(token, urls, records, count) {
    let raw = token,
      suffix = '';
    for (;;) {
      const candidate = tokenCandidate(raw);
      if (!candidate) return { direct: token };
      raw = candidate.raw;
      suffix = candidate.suffix + suffix;
      const { parsed } = candidate;
      if (standaloneReissues.has(raw) && !records[parsed.hash.slice(1)]) {
        count.standalone = (count.standalone ?? 0) + 1;
        incrementCount(count.byUrl, raw);
        return { direct: standaloneReissues.get(raw) + suffix };
      }
      const origin = tasksOrigin(parsed);
      const replacement =
        urls[origin + parsed.pathname] ?? (parsed.pathname === '/' ? urls[origin] : undefined);
      if (replacement || !/[.,;:]$/.test(raw)) return { raw, suffix, parsed, replacement };
      suffix = raw.slice(-1) + suffix;
      raw = raw.slice(0, -1);
    }
  }
  function unresolvedToken(token, parsed) {
    if (tasksOrigin(parsed) !== OLD) return token;
    if (parsed.pathname.startsWith('/api/') && deferredResources.has(OLD + parsed.pathname))
      return token;
    throw Error('Unresolved retired URL: ' + parsed.pathname);
  }
  function mappedToken(resolved, records, count) {
    const { raw, suffix, parsed, replacement } = resolved;
    const to = new URL(replacement);
    if (to.origin !== NEW || to.search || to.hash) throw Error('Invalid canonical URL mapping');
    const hashIndex = raw.indexOf('#');
    const beforeHash = hashIndex < 0 ? raw : raw.slice(0, hashIndex);
    const queryIndex = beforeHash.indexOf('?');
    const query = queryIndex < 0 ? '' : beforeHash.slice(queryIndex);
    let fragment = hashIndex < 0 ? '' : raw.slice(hashIndex);
    if (fragment.startsWith('#tasks-linear-migration-v1.')) {
      const record = fragment.slice(1);
      if (!records[record]) throw Error('Signed fragment outside a complete verified notice');
      fragment = '#' + records[record];
      count.records++;
    }
    count.urls++;
    const path =
      to.pathname === '/' && !raw.slice(parsed.origin.length).startsWith('/') ? '' : to.pathname;
    return to.origin + path + query + fragment + suffix;
  }
  function rewriteToken(token, urls, records, count) {
    if (!tokenCandidate(token)) return token;
    const resolved = resolveToken(token, urls, records, count);
    if (Object.hasOwn(resolved, 'direct')) return resolved.direct;
    if (!resolved.replacement) return unresolvedToken(token, resolved.parsed);
    return mappedToken(resolved, records, count);
  }
  function rewriteUrls(text, urls, records, count) {
    return text.replace(URL_TOKEN, (token) => rewriteToken(token, urls, records, count));
  }
  function rewrite(value, urls, records, count) {
    if (typeof value === 'string') return rewriteUrls(value, urls, records, count);
    if (Array.isArray(value)) return value.map((x) => rewrite(x, urls, records, count));
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, rewrite(v, urls, records, count)]),
      );
    return value;
  }
  function ordinarySpans(text, urls) {
    const result = [];
    for (const match of text.matchAll(URL_TOKEN)) {
      if (match[0].includes('#tasks-linear-migration-v1.') || !explicitMapping(match[0], urls))
        continue;
      const changed = rewriteUrls(match[0], urls, {}, { urls: 0, records: 0 });
      if (changed !== match[0])
        result.push({ start: match.index, end: match.index + match[0].length, changed });
    }
    return result;
  }
  function appendTextSlices(output, bounds, text, start, stop) {
    for (const bound of bounds) {
      const lo = Math.max(start, bound.start),
        hi = Math.min(stop, bound.end);
      if (lo < hi) output.push({ ...structuredClone(bound.node), text: text.slice(lo, hi) });
    }
  }
  function rewriteTextGroup(group, urls, count) {
    const text = group.map((node) => node.text).join(''),
      spans = ordinarySpans(text, urls);
    if (!spans.length) return group;
    let position = 0;
    const bounds = group.map((node) => {
      const start = position;
      position += node.text.length;
      return { start, end: position, node };
    });
    const output = [];
    let cursor = 0;
    for (const span of spans) {
      appendTextSlices(output, bounds, text, cursor, span.start);
      const owner = bounds.find(
        (bound) => bound.start <= span.start && span.start < bound.end,
      ).node;
      output.push({ ...structuredClone(owner), text: span.changed });
      cursor = span.end;
      count.spans++;
    }
    appendTextSlices(output, bounds, text, cursor, text.length);
    return output;
  }
  function textFormat(node) {
    return stable(
      Object.fromEntries(Object.entries(normalize(node, true)).filter(([key]) => key !== 'text')),
    );
  }
  function textGroupEnd(children, start) {
    let end = start + 1;
    while (
      end < children.length &&
      children[end].type === 'text' &&
      textFormat(children[end]) === textFormat(children[start])
    )
      end++;
    return end;
  }
  function rewriteSplitTextUrls(node, urls, count) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
    const result = structuredClone(node);
    if (!result.content) return result;
    const children = result.content.map((child) => rewriteSplitTextUrls(child, urls, count)),
      output = [];
    for (let index = 0; index < children.length;) {
      if (children[index].type !== 'text') {
        output.push(children[index++]);
        continue;
      }
      const end = textGroupEnd(children, index);
      output.push(...rewriteTextGroup(children.slice(index, end), urls, count));
      index = end;
    }
    result.content = output;
    return result;
  }
  function headerParts(text) {
    const divider = /\r?\n[ \t]*(?:---|\*\*\*|___)[ \t]*\r?\n(?:\r?\n|$)/.exec(text.slice(0, 8192));
    if (!divider) throw Error('Missing bounded signed header terminator');
    const header = text.slice(0, divider.index);
    const linkParts = [...header.matchAll(/\[([^\]\r\n]+)\]\(<?(https:\/\/[^<>\s)]+)>?\)/g)];
    const links = linkParts.map((match) => match[2]);
    const records = [...header.matchAll(RECORD)].map((match) => match[1]);
    if (links.length !== 2 || records.length !== 1) throw Error('Unexpected signed header links');
    return {
      header,
      links,
      primaryLabel: linkParts[0][1],
      primaryLabelStart: linkParts[0].index + 1,
      record: records[0],
      length: divider.index + divider[0].length,
    };
  }
  function verifyNativeRemoval(input, primaryCanonical) {
    if (!input.stripPrimary || !primaryCanonical) return;
    if (
      !UUID.test(input.containingTaskId) ||
      input.containingTaskId.toLowerCase() !== primaryCanonical.targetId
    )
      throw Error('Tasks container differs from the exact canonical source mapping');
  }
  function verifyLinearRemoval(input, primary, primaryCanonical) {
    if (!input.removeLinearPrimary) return;
    if (input.stripPrimary || !input.ast || !primary.notice)
      throw Error('Linear primary removal requires a separate native-rich proof');
    const mapping = input.canonicalIdentities.find(
      (row) => sourceKey(row) === sourceKey(primary.notice),
    );
    const deletedAt = mapping?.targetDeletedAt;
    if (
      typeof deletedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T/.test(deletedAt) ||
      !Number.isFinite(Date.parse(deletedAt))
    )
      throw Error('Linear primary removal requires a verified canonical tombstone');
    if (
      !UUID.test(input.containingLinearSourceId) ||
      input.containingLinearSourceId.toLowerCase() !== primary.notice.sourceId.toLowerCase() ||
      mapping.targetId.toLowerCase() !== primaryCanonical.targetId
    )
      throw Error('Linear source container differs from the exact tombstone mapping');
  }
  function verifiedPrimary(context) {
    const { input, source, base, readMigrationNotice, canonicalFor } = context;
    if (input.stripPrimary && input.ast)
      throw Error('Native Tasks primary removal cannot mutate a Linear rich document');
    const primary = readMigrationNotice(source, { ...base, ...(input.expected ?? {}) });
    if (source.startsWith(PREFIX) && !primary.notice)
      throw Error('Primary managed notice was not verified');
    if (primary.notice && (!input.expected || tuple(primary.notice) !== tuple(input.expected)))
      throw Error('Primary notice does not match the authoritative source tuple');
    if (
      !input.stripPrimary &&
      primary.notice &&
      input.containingLinearIdentifier !== primary.notice.code
    )
      throw Error('Fresh containing Linear identifier differs from the verified signed marker');
    const primaryCanonical = primary.notice ? canonicalFor(primary.notice) : null;
    verifyNativeRemoval(input, primaryCanonical);
    verifyLinearRemoval(input, primary, primaryCanonical);
    return { primary, primaryCanonical };
  }
  function signedSegment(match, context, primary) {
    const { input, source, base, readMigrationNotice, createMigrationNotice, canonicalFor } =
      context;
    const fragment = source.slice(match.index),
      old = headerParts(fragment);
    const parsed = readMigrationNotice(fragment.slice(0, old.length), base);
    if (!parsed.notice) throw Error('Copied notice signature was not verified');
    const canonicalIdentity = canonicalFor(parsed.notice);
    const next = headerParts(
      createMigrationNotice('', { ...canonicalIdentity, secret: input.secret }),
    );
    const count = { urls: 0, records: 0 };
    const urls = { [old.links[0].split('#')[0]]: next.links[0].split('#')[0] },
      records = { [old.record]: next.record };
    const relabeledHeader =
      old.header.slice(0, old.primaryLabelStart) +
      next.primaryLabel +
      old.header.slice(old.primaryLabelStart + old.primaryLabel.length);
    const changedHeader = rewriteUrls(relabeledHeader, urls, records, count);
    if (count.records !== 1 || count.urls !== 2)
      throw Error('Signed header replacement count mismatch');
    const checked = readMigrationNotice(changedHeader + '\n\n---\n\n', {
      ...base,
      ...canonicalIdentity,
      appOrigin: NEW,
    });
    if (
      !checked.notice ||
      tuple(checked.notice) !== tuple(canonicalIdentity) ||
      checked.notice.appOrigin !== NEW
    )
      throw Error('Canonical header failed signature or identity verification');
    const remove =
      !!(input.stripPrimary || input.removeLinearPrimary) && match.index === 0 && !!primary.notice;
    return {
      start: match.index,
      end: match.index + (remove ? old.length : old.header.length),
      oldRecord: old.record,
      newRecord: remove ? null : next.record,
      urls,
      records,
      changedHeader: remove ? '' : changedHeader,
      identity: parsed.notice,
      canonicalIdentity,
      primaryUrl: old.links[0],
      primaryLabelBefore: old.primaryLabel,
      primaryLabelAfter: next.primaryLabel,
      remove,
    };
  }
  function standaloneIdentity(url) {
    if (![OLD, NEW].includes(url.origin) || url.username || url.password || url.search)
      throw Error('Standalone migration URL has an unpermitted origin or query');
    const fragment =
      /^tasks-linear-migration-v1\.([0-9a-f-]+)\.([0-9a-f-]+)\.([0-9a-f-]+)\.([A-Z0-9-]+)\.([a-f0-9]{64})$/i.exec(
        url.hash.slice(1),
      );
    if (!fragment) throw Error('Standalone record is incomplete');
    const notice = Object.fromEntries(
      ['organizationId', 'sourceId', 'targetId', 'code'].map((key, index) => [
        key,
        fragment[index + 1],
      ]),
    );
    const permitted = [
      '/tasks/' + notice.code,
      '/tasks/source/linear/' + notice.organizationId + '/' + notice.sourceId,
    ];
    if (!permitted.includes(url.pathname))
      throw Error('Standalone record path differs from signed source');
    return notice;
  }
  function reissueStandalone(text, context) {
    const { input, createMigrationNotice, canonicalFor } = context,
      url = new URL(text),
      notice = standaloneIdentity(url);
    const old = headerParts(
      createMigrationNotice('', { ...notice, appOrigin: url.origin, secret: input.secret }),
    );
    const actual = Buffer.from(url.hash.slice(1)),
      expected = Buffer.from(old.record);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw Error('Standalone full fragment signature was not verified');
    const canonicalIdentity = canonicalFor(notice);
    const next = headerParts(
      createMigrationNotice('', { ...canonicalIdentity, secret: input.secret }),
    );
    const path =
      '/tasks/source/linear/' + canonicalIdentity.organizationId + '/' + canonicalIdentity.sourceId;
    if (new URL(next.links[0]).pathname !== path)
      throw Error('Native generator is not source-aware');
    standaloneReissues.set(text, next.links[1]);
    return {
      sourceUrl: text,
      identity: notice,
      canonicalIdentity,
      oldRecord: old.record,
      newRecord: next.record,
    };
  }
  function standaloneRecords(context, segments) {
    const result = [];
    for (const match of context.source.matchAll(URL_TOKEN)) {
      if (!match[0].includes('#tasks-linear-migration-v1.')) continue;
      if (segments.some((segment) => match.index >= segment.start && match.index < segment.end))
        continue;
      const candidate = tokenCandidate(match[0]);
      if (!candidate) throw Error('Standalone migration URL is invalid');
      result.push(reissueStandalone(candidate.raw, context));
    }
    return result;
  }
  function rewriteDescription(source, segments, maps) {
    const count = { urls: 0, records: 0 };
    let description = '',
      offset = 0;
    for (const segment of segments) {
      description += rewriteUrls(source.slice(offset, segment.start), maps, {}, count);
      description += segment.changedHeader;
      offset = segment.end;
    }
    description += rewriteUrls(source.slice(offset), maps, {}, count);
    return { description, count };
  }
  function businessRemainder(text, hasPrimary, removed) {
    return hasPrimary && !removed ? text.slice(headerParts(text).length) : text;
  }
  function descriptionResult(context, primary, primaryCanonical, segments, standalone) {
    const { description, count } = rewriteDescription(context.source, segments, context.maps);
    if ((count.standalone ?? 0) !== standalone.length)
      throw Error('Standalone text replacement multiplicity mismatch');
    const removed =
      !!(context.input.stripPrimary || context.input.removeLinearPrimary) && !!primary.notice;
    return {
      description,
      beforeHash: hash(context.source),
      afterHash: hash(description),
      primaryNotice: primary.notice,
      primaryCanonical,
      primaryRemoved: removed,
      primaryRemovalReason: removed
        ? context.input.removeLinearPrimary
          ? 'canonical-tombstone'
          : 'native-primary-copy'
        : null,
      businessBeforeHash: hash(businessRemainder(context.source, !!primary.notice, false)),
      businessAfterHash: hash(businessRemainder(description, !!primary.notice, removed)),
      noticeCount: segments.length,
      copiedNoticeCount: segments.length - Number(!!primary.notice),
      standaloneNoticeCount: standalone.length,
      businessReplacements: count.urls,
      changedTuples: [
        ...segments.map((segment) => ({
          identity: segment.identity,
          canonicalIdentity: segment.canonicalIdentity,
          removed: segment.remove,
          oldRecord: segment.oldRecord,
          newRecord: segment.newRecord,
          primaryLabelBefore: segment.primaryLabelBefore,
          primaryLabelAfter: segment.primaryLabelAfter,
        })),
        ...standalone.map(({ identity, canonicalIdentity, oldRecord, newRecord }) => ({
          identity,
          canonicalIdentity,
          oldRecord,
          newRecord,
        })),
      ],
    };
  }
  function blockRule(node, segments) {
    if (node?.type !== 'blockquote') return null;
    const text = JSON.stringify(node);
    const rules = [
      ...new Map(
        segments
          .filter((segment) => text.includes(segment.oldRecord))
          .map((segment) => [segment.oldRecord, segment]),
      ).values(),
    ];
    if (rules.length > 1) throw Error('Ambiguous signed blockquote structure');
    return rules[0] ?? null;
  }
  function primaryLinkRuns(node, href) {
    const paragraph = node.content?.[0];
    if (paragraph?.type !== 'paragraph')
      throw Error('Native managed link lacks its primary paragraph');
    const found = (paragraph.content ?? []).flatMap((child, index) =>
      child.type === 'text' &&
      child.marks?.some((mark) => mark.type === 'link' && mark.attrs?.href === href)
        ? [{ child, index }]
        : [],
    );
    if (!found.length || found.at(-1).index - found[0].index + 1 !== found.length)
      throw Error('Native managed link must be one contiguous primary text run');
    return found.map((item) => item.child);
  }
  function relabelSignedBlock(node, rule) {
    const changed = structuredClone(node),
      runs = primaryLinkRuns(changed, rule.primaryUrl);
    if (runs.map((run) => run.text).join('') !== rule.primaryLabelBefore)
      throw Error('Native managed link label differs from the verified signed header');
    let offset = 0;
    for (const [index, run] of runs.entries()) {
      const end =
        index === runs.length - 1 ? rule.primaryLabelAfter.length : offset + run.text.length;
      run.text = rule.primaryLabelAfter.slice(offset, end);
      offset = end;
    }
    return { node: changed, primaryLinkRuns: runs.length };
  }
  function rewriteSignedBlock(node, rule, state, rootIndex, primary) {
    const count = { urls: 0, records: 0 },
      relabeled = relabelSignedBlock(node, rule),
      changed = rewrite(relabeled.node, rule.urls, rule.records, count);
    if (count.records !== 1 || count.urls !== relabeled.primaryLinkRuns + 1)
      throw Error('Native signed block replacement mismatch');
    state.seen.set(rule.oldRecord, (state.seen.get(rule.oldRecord) ?? 0) + 1);
    if (primary.notice && rootIndex === 0) state.primaryRecords += count.records;
    else state.copiedRecords += count.records;
    return changed;
  }
  function visitAst(node, context, rootIndex = null) {
    const { segments, state, primary, maps } = context,
      rule = blockRule(node, segments);
    if (rule) return rewriteSignedBlock(node, rule, state, rootIndex, primary);
    countNativeAutolink(node, state);
    if (Array.isArray(node)) return node.map((child) => visitAst(child, context));
    if (node && typeof node === 'object')
      return Object.fromEntries(
        Object.entries(node).map(([key, value]) => [
          key,
          visitAstProperty(key, value, node.type, context),
        ]),
      );
    return typeof node === 'string' ? rewriteUrls(node, maps, {}, state.business) : node;
  }
  function visitAstProperty(key, value, type, context) {
    if (key === 'content' && Array.isArray(value))
      return value.map((child, index) => visitAst(child, context, type === 'doc' ? index : null));
    return visitAst(value, context);
  }
  function verifyAstCounts(state, primary, result, segments, standalone) {
    if (
      state.primaryRecords !== Number(!!primary.notice) ||
      state.copiedRecords !== result.copiedNoticeCount
    )
      throw Error('Primary and copied record counts differ from verified description');
    verifyStandaloneCounts(state, standalone);
    const expected = new Map();
    for (const segment of segments)
      expected.set(segment.oldRecord, (expected.get(segment.oldRecord) ?? 0) + 1);
    if (stable(Object.fromEntries(state.seen)) !== stable(Object.fromEntries(expected)))
      throw Error('Exact changed signed tuple set mismatch');
  }
  function plainHeaderNodes(node) {
    return (
      ['blockquote', 'paragraph', 'text'].includes(node?.type) &&
      (node.content ?? []).every(plainHeaderNodes)
    );
  }
  function removeLinearPrimaryNodes(before, ast, input) {
    if (!input.removeLinearPrimary) return 0;
    if (
      before.type !== 'doc' ||
      before.content?.[0]?.type !== 'blockquote' ||
      before.content?.[1]?.type !== 'horizontal_rule' ||
      !plainHeaderNodes(before.content[0])
    )
      throw Error('Verified Linear header has an unexpected native boundary or protected content');
    ast.content = ast.content.slice(2);
    return 2;
  }
  function transformAst(context, primary, segments, standalone, result) {
    const before = structuredClone(context.input.ast),
      state = {
        primaryRecords: 0,
        copiedRecords: 0,
        seen: new Map(),
        business: { urls: 0, records: 0, standalone: 0, byUrl: new Map() },
        autolinks: standaloneAutolinks(context.source, standaloneReissues),
        autolinkPairs: new Map(),
      };
    const splitText = { spans: 0 };
    const ast = visitAst(rewriteSplitTextUrls(before, context.maps, splitText), {
      segments,
      primary,
      maps: context.maps,
      state,
    });
    verifyAstCounts(state, primary, result, segments, standalone);
    const removedPrimaryNodes = removeLinearPrimaryNodes(before, ast, context.input);
    const expectedImages = rewrite(images(before), context.maps, {}, { urls: 0, records: 0 });
    if (stable(images(ast)) !== stable(expectedImages))
      throw Error('Unexpected protected image mutation');
    return {
      ast,
      astHash: hash(ast),
      imageCount: images(ast).length,
      beforeImageHash: hash(images(before)),
      afterImageHash: hash(images(ast)),
      primaryRecords: removedPrimaryNodes ? 0 : state.primaryRecords,
      verifiedPrimaryRecords: state.primaryRecords,
      removedPrimaryNodes,
      copiedRecords: state.copiedRecords,
      ordinaryUrlTextSpans: splitText.spans,
    };
  }
  function isDeferred(parsed) {
    return (
      tasksOrigin(parsed) === OLD &&
      parsed.pathname.startsWith('/api/') &&
      deferredResources.has(OLD + parsed.pathname)
    );
  }
  function assertFinalText(text) {
    const checked = text.replace(URL_TOKEN, (token) => {
      const candidate = tokenCandidate(token);
      return candidate && isDeferred(candidate.parsed) ? candidate.suffix : token;
    });
    if (/(?<![a-z0-9.-])tasks-ultrabricks\.vercel\.app(?![a-z0-9-]|\.[a-z0-9])/i.test(checked))
      throw Error('Unresolved retired-origin reference remains after transformation');
  }
  function assertTextRuns(children) {
    let text = '';
    for (const child of children) {
      if (child?.type === 'text' && typeof child.text === 'string') text += child.text;
      else {
        assertFinalText(text);
        text = '';
      }
    }
    assertFinalText(text);
  }
  function assertFinalAst(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const child of value) assertFinalAst(child);
      return;
    }
    if (Array.isArray(value.content)) assertTextRuns(value.content);
    for (const child of Object.values(value)) assertFinalAst(child);
  }
  async function transform(input) {
    if (Object.hasOwn(input, 'parserPath'))
      throw Error('The origin verifier is fixed by the release');
    const allowed = (input.allowedIdentities ?? [input.expected]).filter(Boolean);
    const context = {
      readMigrationNotice,
      createMigrationNotice,
      input,
      source: input.description,
      maps: input.businessUrlMap ?? {},
      base: { appOrigin: NEW, legacyAppOrigin: OLD, secret: input.secret },
      canonicalFor: canonicalTargets(input, allowed),
    };
    const { primary, primaryCanonical } = verifiedPrimary(context);
    const segments = [...context.source.matchAll(/^> \*\*Managed in Tasks-app\*\*/gm)].map(
      (match) => signedSegment(match, context, primary),
    );
    const standalone = standaloneRecords(context, segments);
    if ([...context.source.matchAll(RECORD)].length !== segments.length + standalone.length)
      throw Error('Signed markers outside complete verified notices or exact standalone URLs');
    const result = descriptionResult(context, primary, primaryCanonical, segments, standalone);
    if (input.ast) {
      Object.assign(result, transformAst(context, primary, segments, standalone, result));
      assertFinalText(stable(result.ast));
      assertFinalAst(result.ast);
    }
    assertFinalText(result.description);
    return result;
  }

  if (!Array.isArray(options.deferredUrlBases ?? []))
    throw Error('Deferred API paths must be an explicit list');
  for (const base of options.deferredUrlBases ?? []) {
    const url = new URL(base);
    if (
      url.origin !== OLD ||
      !url.pathname.startsWith('/api/') ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    )
      throw Error('Only explicit retired API/resource paths may be held unchanged');
    deferredResources.add(OLD + url.pathname);
  }
  return {
    transform,
    rewriteUrls,
    assertFinalText,
    summarizeAst: (ast) => ({ ast, imageCount: images(ast).length, imageHash: hash(images(ast)) }),
    verifyAst: (actual, expected) => ({
      exact: stable(actual) === stable(expected),
      semantic: stable(normalize(actual, true)) === stable(normalize(expected, true)),
      imagesExact: stable(images(actual)) === stable(images(expected)),
      imageCount: images(actual).length,
      imageHash: hash(images(actual)),
      astHash: hash(actual),
    }),
  };
}
export async function transformOriginText(input) {
  return createOriginTransformer(input).transform(input);
}
