'use strict';

const SELF_NAME = /(?:^|[^\p{L}])(?:меня\s+зовут|мо[её]\s+имя|имя)[\s:–—,«"-]+([а-яё]{2,30}(?:-[а-яё]{2,30})?)(?!\p{L})/giu;
const NOT_NAME = /^(?:да|нет|ага|не|на|для|как|это|уже|записано|неверно|другое|моё|мое|завтра|сегодня|пожалуйста|надо|по|его|её|ее)$/iu;
const SPELLING = /(?:^|[^\p{L}])([а-яё](?:[\s,.-]+[а-яё]){2,24})(?!\p{L})/iu;
const key = (name) => name.toLowerCase().replace(/ё/g, 'е');

function nameIn(text, allowShortAnswer = false) {
  const match = [...text.matchAll(SELF_NAME)].at(-1);
  if (!match && allowShortAnswer) {
    const word = text.trim().match(/^([а-яё]{2,30}(?:-[а-яё]{2,30})?)[.!]?$/iu)?.[1];
    return word && !NOT_NAME.test(word) ? { first: word } : null;
  }
  if (!match || NOT_NAME.test(match[1])) return null;
  const after = text.slice(match.index + match[0].length);
  const second = after.match(/^\s+([А-ЯЁ][а-яё-]{1,30})(?!\p{L})/u)?.[1];
  return { first: match[1], extra: second && !NOT_NAME.test(second) ? second : null };
}

function latestIntroduction(turns) {
  let latest = null;
  let previous;
  for (const turn of turns) {
    if (turn.role === 'user') {
      if (/(?:^|[^\p{L}])(?:не меня|не себя|двоих|реб[её]нка|сын[ау]|доч(?:ку|ь|ери)|мужа|жену|подругу|для другого)(?!\p{L})/iu.test(turn.text)) return null;
      const split = previous?.role === 'user' && /(?:имя|меня зовут)\s*$/iu.test(previous.text)
        && turn.startMs - previous.endMs <= 2000;
      const text = split ? previous.text.trim() + ' ' + turn.text.trim() : turn.text.trim();
      const askedName = previous?.role === 'assistant' && /как вас зовут|назовите имя|как вас записать|имя как|по буквам/iu.test(previous.text);
      const spelled = (askedName || /(?:имя|по буквам)/iu.test(text)) && text.match(SPELLING);
      if (spelled) {
        const letters = spelled[1].replace(/[^\p{L}]/gu, '');
        latest = { first: letters[0].toUpperCase() + letters.slice(1).toLowerCase(), spelled: true };
      } else {
        const name = nameIn(text, askedName);
        if (name) {
          latest = {
            ...name, startMs: split ? previous.startMs : turn.startMs, endMs: turn.endMs,
            askedName, prior: latest?.first, original: latest?.original || name.first,
          };
        }
      }
    }
    previous = turn;
  }
  return latest;
}

function createLiveNameCheck(transcribe) {
  // Per-call cache only. Slot lookup and booking often refer to the same introduction.
  const checks = new Map();
  async function check(turns) {
    const intro = latestIntroduction(turns);
    if (!intro) return null;
    if (intro.spelled) return { candidate: intro.first, spelled: true };
    const id = intro.startMs + ':' + intro.endMs;
    if (!checks.has(id) && checks.size < 3) {
      checks.set(id, Promise.resolve().then(() => transcribe(intro))
        .then((text) => nameIn(text, intro.askedName)).catch(() => null));
    }
    const heard = await checks.get(id);
    const candidate = heard?.first || intro.first;
    const conflict = key(candidate) !== key(intro.first)
      || (intro.prior && key(intro.prior) !== key(intro.first))
      || (!heard && key(intro.original) !== key(intro.first));
    const extra = intro.extra || heard?.extra;
    const extraAgrees = extra && key(intro.extra || '') === key(heard?.extra || '');
    return {
      candidate,
      disputedExtra: !extraAgrees ? extra : undefined,
      conflict: Boolean(conflict),
    };
  }

  function advice(name) {
    if (!name || name.conflict) {
      return 'Имя неясно. Не повторяй спорный вариант. Попроси один раз назвать имя по буквам и дождись ответа перед записью.';
    }
    return 'Имя для сверки: ' + name.candidate + '. Не добавляй фамилию от себя. Если имя нужно для записи, повтори его без склонения и дождись подтверждения.';
  }

  function blocksBooking(name, args) {
    if (!name || args.action !== 'CREATE') return false;
    if (name.conflict) return true;
    if (name.disputedExtra) {
      const fields = [args.title, args.reason, args.customerName].filter(Boolean).join(' ');
      if (key(fields).split(/[^\p{L}-]+/u).includes(key(name.disputedExtra))) return true;
    }
    const supplied = args.customerName?.trim().split(/\s+/u)[0];
    if (!supplied) return false;
    if (key(supplied) === key(name.candidate)) return false;
    // Reject conflicting near matches, not reservations for another person.
    return key(supplied).slice(0, 3) === key(name.candidate).slice(0, 3);
  }

  return { check, advice, blocksBooking };
}

module.exports = { createLiveNameCheck };
