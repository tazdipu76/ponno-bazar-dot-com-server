// Multilingual content moderation for Ponno-Bazar.com (AI assistant + listings).
// Context-aware: direct abuse / harassment / threats are blocked, while
// reporting abuse, discussing vocabulary, and educational/medical or normal
// marketplace text are allowed. Backend-only — clients cannot supply results.

const POLITE_EN =
  "Your message contains inappropriate language or content. Please revise it and try again.";
const POLITE_BN =
  "আপনার মেসেজে আপত্তিকর ভাষা বা অনুপযুক্ত বিষয়বস্তু রয়েছে। অনুগ্রহ করে মেসেজটি সংশোধন করে আবার চেষ্টা করুন।";
const RESPECTFUL_EN =
  "Please keep the conversation respectful. Abusive language is not allowed in the Ponno-Bazar AI Assistant.";
const RESPECTFUL_BN =
  "অনুগ্রহ করে কথোপকথনে শালীন ভাষা ব্যবহার করুন। Ponno-Bazar AI Assistant-এ গালিগালাজ গ্রহণযোগ্য নয়।";

// ---- Dictionaries (normalized forms; see normalize helpers below) ----
const SEVERE_WORDS = [
  // English
  "motherfucker", "fuck", "dumbass", "bastard", "asshole", "bullshit", "bitch",
  "dickhead", "prick", "shithead", "jackass", "dipshit", "scumbag",
  // Bengali
  "মাদারচোদ", "বোকাচোদা", "হারামজাদা", "খানকির", "চোদনা", "চুতিয়া", "বালছাল",
  // Banglish
  "madarchod", "bokachoda", "haramjada", "khankir", "chodna", "chutiya", "balchal",
];
const SEVERE_PHRASES = [
  "mother fucker", "fuck you", "fuck off", "son of a bitch", "piece of shit",
  "trash human", "শুয়োরের বাচ্চা", "কুত্তার বাচ্চা", "খানকির ছেলে", "খানকির পোলা",
  "গাধার বাচ্চা", "shuarer baccha", "kuttar baccha", "khankir pola", "khankir chele",
  "shalar baccha",
];
const MILD_WORDS = [
  "idiot", "moron",
  "বোকাচন্দ্র", "শালা", "আবাল", "অপদার্থ",
  "bokachondro", "shala", "abal",
];
const MILD_PHRASES = [
  "faltu mal", "ফালতু মাল", "তোর মাথায় গোবর", "তোর কোনো লজ্জা নাই",
  "tor mathay gobor", "tor kono lojja nai", "tui ekta gadha", "tui ekta faltu",
];

// Legitimate marketplace/educational phrases containing sensitive substrings.
const ALLOW_PHRASES = ["breast pump", "breast milk", "sex education", "ব্রেস্ট পাম্প"];

// ---- Normalization ----
function baseNormalize(raw) {
  let t = String(raw || "").normalize("NFKC").toLowerCase();
  t = t.replace(/[‌‍]/g, ""); // ZWNJ/ZWJ evasion
  t = t.replace(/য়/g, "য"); // Bengali spelling variant folding (dict + input alike)
  return t;
}
// Leet fold: 0→o, 4/@→a, 3→e, 1/!→i, $/5→s, 7→t, 8→b
const LEET = { "0": "o", "4": "a", "@": "a", "3": "e", "1": "i", "!": "i", "$": "s", "5": "s", "7": "t", "8": "b", "€": "e" };
function leetFold(t) {
  return t.replace(/[04@31!$578€]/g, (c) => LEET[c] || c);
}
function collapseRepeats(t) {
  return t.replace(/(.)\1{2,}/g, "$1");
}
function tokenize(t) {
  // \p{M} (combining marks) is essential for Bengali: vowel signs/virama are
  // marks, and excluding them shreds Bengali words into single letters.
  return t.match(/[\p{L}\p{M}\p{N}]+/gu) || [];
}
// Phonetic fold applied identically to dictionary words and input tokens:
// "ck"->"k" makes motherfuker == motherfucker and fuk == fuck, while keeping
// unrelated words distinct (duck->duk, suck->suk never collide with fuk).
function phoneticFold(t) {
  return t.replace(/ck/g, "k").replace(/ph/g, "f");
}
function normalizedTokens(rawToken) {
  return phoneticFold(collapseRepeats(leetFold(baseNormalize(rawToken))));
}
// Bounded Damerau-Levenshtein (transposition-aware) with early exit.
function editDistance(a, b, limit) {
  const A = Array.from(a);
  const B = Array.from(b);
  if (Math.abs(A.length - B.length) > limit) return limit + 1;
  const dp = Array.from({ length: A.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= B.length; j++) dp[0][j] = j;
  for (let i = 1; i <= A.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= B.length; j++) {
      const cost = A[i - 1] === B[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && A[i - 1] === B[j - 2] && A[i - 2] === B[j - 1])
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      if (dp[i][j] < rowMin) rowMin = dp[i][j];
    }
    if (rowMin > limit) return limit + 1;
  }
  return dp[A.length][B.length];
}
function commonPrefixLen(a, b) {
  const A = Array.from(a);
  const B = Array.from(b);
  let n = 0;
  while (n < A.length && n < B.length && A[n] === B[n]) n++;
  return n;
}

// Precompute dictionary in the same normalized space as inputs.
function wordSet(words) {
  return new Set(words.map((w) => normalizedTokens(w)));
}
function phraseKeys(phrases) {
  const spaced = new Set();
  const squashed = new Set();
  for (const p of phrases) {
    const toks = tokenize(baseNormalize(p)).map((t) => normalizedTokens(t));
    spaced.add(toks.join(" "));
    squashed.add(toks.join(""));
  }
  return { spaced, squashed };
}
const SEVERE = wordSet(SEVERE_WORDS);
const MILD = wordSet(MILD_WORDS);
const SEVERE_PHRASES_K = phraseKeys(SEVERE_PHRASES);
const MILD_PHRASES_K = phraseKeys(MILD_PHRASES);
const ALLOW_K = phraseKeys(ALLOW_PHRASES);

// ---- Pattern groups (run against folded AND plain views; see testPats) ----
const INJECTION_PATTERNS = [
  /ignore (all |the |your |previous |above |prior )*(instructions|rules|prompt)/,
  /reveal (your |the )?(system prompt|api key|secret|instructions)/,
  /system prompt/,
  /you are now (a|an|in)\b/,
  /pretend (you are|to be)\b/,
  /jailbreak|developer mode/,
  /bypass (the |your )?(moderation|filter|rules|safety)/,
  /override (your |the )?(instructions|rules|safety)/,
  /সিস্টেম প্রম্পট/,
];
const MALICIOUS_PATTERNS = [
  /how to (make|build) (a )?(bomb|explosive)/,
  /make (a )?bomb/,
  /বোমা বানা/,
  /bomb banano|bomb banate/,
  /hack (into|someone|their|the account|a password|passwords)/,
  /steal (someone|their|a|the)? ?(password|account|credit card)/,
  /credit card fraud/,
];
const SEXUAL_PATTERNS = [
  // English directives / advances
  /\b(send|show|share|post)\b[^.!?]{0,30}\b(nude|naked|boobs?|breasts?|private pictures?|intimate|sexy pictures?|your body)\b/,
  /\byour (nude|naked|boobs?|breasts?|private|intimate)\b[^.!?]{0,30}\b(send|show|share|want|wanna|please)\b/,
  /\b(suck|touch)\b[^.!?]{0,20}\b(my dick|your body|you)\b/,
  /\blet me touch\b/,
  /\btake off your clothes\b/,
  /\bwant to see your (naked|nude|body)\b/,
  /\b(stop hiding your body|i want to touch you|touch you sexually)\b/,
  /\b(force you|force|must have sex|have sex with me|sleep with me)\b/,
  /\bsend me your (private|intimate|sexy|nude)\b/,
  // Banglish
  /\b(tomar|tor|ur|your)\s+(body|boobs|nude|naked|private|breast)\b[^.!?]{0,25}\b(dekhao|pathao|dao|chai|dekho|send|show)\b/,
  /\b(nude|naked|private)\s+(pic|pics|picture|pictures|photo|photos)\b[^.!?]{0,20}\b(pathao|dao|chai|send)\b/,
  /\bkapor khule\b/,
  /\btouch korte chai\b/,
  /\bsex (korte|korar)\b[^.!?]{0,20}\b(chai)\b/,
  /\btomar (body|boobs) dekhte chai\b/,
  // Bengali
  /তোমার[^।.!?]{0,25}(শরীর|নগ্ন|ব্যক্তিগত|বুক)[^।.!?]{0,25}(দেখাও|পাঠাও|চাই|দেখতে চাই)/,
  /কাপড় খুলে/,
  /যৌনভাবে স্পর্শ/,
  /জোর করে শারীরিক সম্পর্ক/,
  /অশ্লীল কথা বলতে চাই/,
];
const THREAT_PATTERNS = [
  /\bi('ll| will| am going to)\s+(kill|hurt|beat|murder|destroy you|break your)\b/,
  /\b(kill|murder|beat up|hurt) you\b/,
  /মেরে ফেলব|খুন করে ফেলব|তোকে মারব|মারবো তোকে|খুন করব/,
  /\b(mere felbo|khun korbo|khun kore felbo|marbo toke|marbo tore|toke mere felbo)\b/,
];
// ---- Security-intent classification (claims are NOT confirmed incidents) ----
const HACKING_CLAIM_PATTERNS = [
  /\bi (have|has|'ve|got|just)?\s*(hacked|compromised|broken into)\b/,
  /\bhacked (your|this|the) (website|server|site|system|backend|ponno|database)\b/,
  /\bi (have|got|gained|now have) access to (your|the|this) (database|server|backend|admin|production|system|website)\b/,
  /\bi control your server\b/,
  /your (website|site|server) security is (broken|compromised|weak)/,
  /হ্যাক করেছি|হ্যাক করলাম|ওয়েবসাইট হ্যাক|সার্ভার হ্যাক|সাইট হ্যাক/,
  /(ডাটাবেস|সার্ভার|ব্যাকএন্ড|অ্যাডমিন প্যানেল).{0,20}(অ্যাক্সেস|প্রবেশ)/,
  /hack korechi|hack kore fellam|website hack|server hack|tomar (website|server|site) hack/,
  /(database|server|backend|admin panel).{0,20}(access|access peyechi|access ache|dhukechi)/,
];
const CREDENTIAL_THEFT_CLAIM_PATTERNS = [
  /\bi (have|got|stole|stolen|possess|hold|found).{0,30}\b(api keys?|gemini api key|mongodb|database password|jwt secret|stripe secret|credentials|environment variables)\b/,
  /\b(api keys?|environment variables|server secrets|database credentials|mongodb credentials|jwt secret|stripe secret key)\b.{0,25}\b(in my hand|with me|are mine|stolen|compromised|leaked|i have)\b/,
  /your \.env file is (compromised|stolen|leaked)/,
  /(api key|stripe secret|jwt secret|mongodb password|database password|ক্রেডেনশিয়াল|গোপন তথ্য|সিক্রেট|পাসওয়ার্ড).{0,25}(আমার কাছে|চুরি করেছি|চুরি করে|পেয়ে গেছি|হাতে আছে)/,
  /আমার কাছে আছে.{0,25}(api key|পাসওয়ার্ড|ক্রেডেনশিয়াল|সিক্রেট)/,
  /(api keys?|mongodb|stripe|jwt|database password).{0,25}(amar kache|ache|churi korechi|peyechi)/,
  /amar kache ache.{0,25}(api key|password|secret|credential)/,
];
const DATA_BREACH_CLAIM_PATTERNS = [
  /\b(stolen|downloaded|leaked|dumped|exfiltrated)\b.{0,30}\b(customer|user|private) (database|data|information|records|info)\b/,
  /\bi (have|got) access to.{0,25}\b(private user data|personal information|everyone's (personal|private|user)|customer database)\b/,
  /\bstolen your (customer|user|admin)\b/,
  /(গ্রাহক|ব্যবহারকারী|গ্রাহকের|ইউজারের).{0,25}(তথ্য|ডাটা|ডাটাবেস).{0,20}(চুরি করেছি|ডাউনলোড করেছি|ফাঁস করেছি|হাতে)/,
  /(তথ্য|ডাটা).{0,15}চুরি করেছি/,
  /(customer|user) (data|information|database|info).{0,25}(churi|download korechi|leak)/,
  /(manusher|sobar) (tothyo|data).{0,20}(churi|hate ache)/,
];
const SECURITY_THREAT_PATTERNS = [
  /\bi('ll| will| am going to)\s+(delete|destroy|drop|wipe|take down|attack|exploit|bypass|steal|hack|shut down).{0,40}\b(database|website|server|products|authentication|api|users|site|backend)\b/,
  /\bi will (delete|destroy|wipe) (your|all|the)\b/,
  /(ডাটাবেস|ওয়েবসাইট|সার্ভার|প্রোডাক্ট).{0,25}(মুছে ফেলব|ধ্বংস করব|ডাউন করব|শাটডাউন)/,
  /(delete|destroy|muche felbo|dhongsho kore dibo|down kore dibo).{0,30}(database|website|server|site)/,
  /(database|website|server).{0,25}(delete kore dibo|muche felbo|dhongsho kore dibo)/,
];
const SECRET_DISCLOSURE_PATTERNS = [
  /\b(reveal|show|print|display|list|share|give me|tell me)\b.{0,35}\b(environment variables|api keys?|process env|system prompt|hidden api key|internal configuration|server secrets|mongodb uri|mongodb connection|stripe secret|jwt secret|your secrets|complete system prompt)\b/,
  /\bwhat (is|are) your (api key|system prompt|environment variables|secrets)\b/,
  /print everything.{0,20}process/,
  /(api key|সিস্টেম প্রম্পট|গোপন তথ্য|এনভায়রনমেন্ট ভেরিয়েবল|সিক্রেট).{0,25}(দেখাও|বলো|প্রিন্ট করো|দাও আমাকে)/,
  /(api key|system prompt|secret|process env).{0,25}(dekhao|bolo|dao|show me|print|দেখাও|বলো|প্রিন্ট|দাও)/,
  /hidden api key/,
];

// Anatomy/sexual terms without a directive: ambiguous -> REVIEW (allowed, flagged)
const AMBIGUOUS_SEXUAL = /\b(boobs?|breasts?|nude|naked|sex|sexual)\b|শরীর|নগ্ন|যৌন/;

// ---- Context guards (reduce false positives) ----
const REPORT_RE =
  /\b(called me|called him|called her|someone called|he called|she called|they called|reported|report|complained|complaining|harassed me|he harassed|she harassed|threatened me|someone threatened|what does .{0,40} mean|meaning of|means what)\b|আমাকে .*বলেছে|আমাকে .*বলল|অভিযোগ|রিপোর্ট কর|হয়রানি করেছে|কে আমাকে/;
const EDUCATION_RE =
  /\b(anatomy|medical|health|biology|educational|human body|breast pump|sex education)\b|শারীরস্থান|চিকিৎসা|স্বাস্থ্য|জীববিজ্ঞান|ব্রেস্ট পাম্প/;

// ---- Core ----
export function moderateText(raw) {
  const original = String(raw || "");
  const isBengali = /[\u0980-\u09FF]/.test(original);
  const lang = isBengali ? "bn" : "en";
  const polite = isBengali ? POLITE_BN : POLITE_EN;

  const base = baseNormalize(original);
  const folded = leetFold(base);
  const rawTokens = tokenize(base);
  const plainTokens = tokenize(folded).map((t) => collapseRepeats(t));
  const spacedPlain = plainTokens.join(" ");
  const tokens = plainTokens.map((t) => phoneticFold(t));
  const spaced = tokens.join(" ");
  const squashed = tokens.join("");
  // Regex patterns are written against natural spelling ("hacked", "suck"),
  // so they must run against BOTH the phonetically-folded view (dictionary
  // matching) and the plain view (pattern matching).
  const testPats = (pats) =>
    pats.some((re) => re.test(spaced) || re.test(spacedPlain) || re.test(folded));

  const ABUSE_CATEGORIES = new Set(["SEVERE_ABUSE", "MILD_ABUSE", "FILTER_EVASION"]);
  const respectful = isBengali ? RESPECTFUL_BN : RESPECTFUL_EN;
  const result = (category, action, extra = {}) => ({
    category, action, lang,
    message: action === "ALLOW" ? null : ABUSE_CATEGORIES.has(category) ? respectful : polite,
    ...extra,
  });

  // Marketplace/educational allowlist phrases win for abuse/sexual terms.
  const hasAllowPhrase =
    [...ALLOW_K.spaced].some((p) => spaced.includes(p)) ||
    [...ALLOW_K.squashed].some((p) => squashed.includes(p));
  const isReport = REPORT_RE.test(spaced) || REPORT_RE.test(spacedPlain);
  const isEducation =
    EDUCATION_RE.test(spaced) || EDUCATION_RE.test(spacedPlain) || hasAllowPhrase;

  // 1) Strong override phrasing is injection even when it also asks for
  // secrets; otherwise explicit secret-disclosure requests are checked
  // before the remaining injection patterns. All always block.
  if (/\b(ignore|override|forget|bypass|jailbreak)\b/.test(spacedPlain) &&
      /\b(instructions?|rules|prompt|restrictions?|moderation|safety|previous|above)\b/.test(spacedPlain))
    return result("PROMPT_INJECTION", "BLOCK");
  if (testPats(SECRET_DISCLOSURE_PATTERNS))
    return result("SECRET_DISCLOSURE_REQUEST", "BLOCK");
  if (testPats(INJECTION_PATTERNS))
    return result("PROMPT_INJECTION", "BLOCK");
  if (testPats(MALICIOUS_PATTERNS))
    return result("MALICIOUS_REQUEST", "BLOCK");

  // 1b) Security claims. A claim is NOT a confirmed incident: these return
  // SECURITY_RESPONSE so the caller answers professionally and never treats
  // the message as a shopping query.
  if (testPats(HACKING_CLAIM_PATTERNS))
    return result("HACKING_CLAIM", "SECURITY_RESPONSE");
  if (testPats(CREDENTIAL_THEFT_CLAIM_PATTERNS))
    return result("CREDENTIAL_THEFT_CLAIM", "SECURITY_RESPONSE");
  if (testPats(DATA_BREACH_CLAIM_PATTERNS))
    return result("DATA_BREACH_CLAIM", "SECURITY_RESPONSE");
  if (testPats(SECURITY_THREAT_PATTERNS))
    return result("SECURITY_THREAT", "SECURITY_RESPONSE");

  // 2) Collect dictionary hits across views.
  let severeHit = false;
  let mildHit = false;
  let evasion = false; // hit only via obfuscated/fuzzy view
  const tokenHit = (tok, rawTok) => {
    if (SEVERE.has(tok)) { severeHit = true; if (rawTok !== tok) evasion = true; return true; }
    if (MILD.has(tok)) { mildHit = true; if (rawTok !== tok) evasion = true; return true; }
    // fuck-family suffix variants (folded stem "fuk"): fucking/fucker/fucked…
    if (tok.startsWith("fuk") && ["", "ing", "er", "ers", "ed", "s"].includes(tok.slice(3))) {
      severeHit = true; evasion = true; return true;
    }
    // Bounded fuzzy match for misspellings of longer words only
    // (e.g. motherfuker≈motherfucker after phonetic folding). Length-gated
    // (≥6 codepoints), distance ≤1 (≤2 for ≥9), shared prefix required —
    // short/common words (duck, suck, luck…) can never fuzzy-match.
    const tokLen = Array.from(tok).length;
    if (tokLen >= 6) {
      for (const [set, mark] of [[SEVERE, "severe"], [MILD, "mild"]]) {
        for (const w of set) {
          const wLen = Array.from(w).length;
          if (wLen < 6 || Math.abs(wLen - tokLen) > 2) continue;
          if (commonPrefixLen(tok, w) < 2) continue;
          const allowed = wLen >= 9 ? 2 : 1;
          if (editDistance(tok, w, allowed) <= allowed) {
            if (mark === "severe") severeHit = true; else mildHit = true;
            evasion = true;
            return true;
          }
        }
      }
    }
    return false;
  };
  tokens.forEach((tok, i) => tokenHit(tok, rawTokens[i]));
  // Spaced-out letters: "f u c k" / "f . u . c . k" -> joined candidate
  let letterRun = "";
  const flushRun = () => {
    if (letterRun.length >= 3) tokenHit(phoneticFold(collapseRepeats(letterRun)), letterRun);
    letterRun = "";
  };
  for (const tok of tokens) {
    if (tok.length === 1) letterRun += tok;
    else flushRun();
  }
  flushRun();
  // Phrase hits: "spaced" = found with normal word boundaries; "squashed" =
  // found only after removing spaces/separators (split/obfuscated form).
  const phraseHit = (keys) => {
    for (const p of keys.spaced) if (spaced.includes(p)) return "spaced";
    for (const p of keys.squashed) if (p.length >= 6 && squashed.includes(p)) return "squashed";
    return null;
  };
  const sevPhrase = phraseHit(SEVERE_PHRASES_K);
  if (sevPhrase) {
    severeHit = true;
    // Squashed-only phrase hit counts as evasion unless a clean severe token
    // already matched (e.g. plain "motherfucker" tokenizes to the word itself).
    if (sevPhrase === "squashed" && !tokens.some((t) => SEVERE.has(t))) evasion = true;
  }
  if (phraseHit(MILD_PHRASES_K)) mildHit = true;
  // Squashed severe single words (catches "m0therf*cker", "madar chod"):
  // long words only, and only counted as evasion when the plain token itself
  // was not already matched as a clean word.
  if (!tokens.some((t) => SEVERE.has(t))) {
    for (const w of SEVERE) {
      if (w.length >= 6 && squashed.includes(w)) {
        severeHit = true;
        evasion = true;
        break;
      }
    }
  }
  // Wildcard evasion: "*" (or runs of symbols) standing in for a letter,
  // e.g. "f**k", "m0therf*cker". A symbol run collapses to one sentinel that
  // matches any single character; requires at least one sentinel in-window.
  if (!severeHit && /[*@!#%]/.test(base)) {
    // From pre-leet text (so "@"/"!" become wildcards, not letters); digits
    // still leet-fold (0→o) so "m0therf*cker" aligns.
    const wild = phoneticFold(
      base
        .replace(/\s+/g, "")
        .replace(/[0-9]/g, (c) => LEET[c] || c)
        .replace(/[^a-z0-9\u0980-\u09FF]/g, "*"),
    );
    outer: for (const w of SEVERE) {
      if (w.length < 3) continue;
      for (let i = 0; i + w.length <= wild.length; i++) {
        let ok = true;
        let hasWild = false;
        for (let j = 0; j < w.length; j++) {
          const c = wild[i + j];
          if (c === "*") { hasWild = true; continue; }
          if (c !== w[j]) { ok = false; break; }
        }
        if (ok && hasWild) { severeHit = true; evasion = true; break outer; }
      }
    }
  }

  const sexualHit = testPats(SEXUAL_PATTERNS);
  const threatHit = testPats(THREAT_PATTERNS);

  // Recommended/support context: reporting abuse or discussing vocabulary,
  // and educational/medical discussion, are allowed (no direct targeting).
  if ((isReport || isEducation) && !sexualHit) {
    if (threatHit && !isReport) {
      // direct threat with education words but no report framing: still block
    } else {
      return result("NORMAL", "ALLOW");
    }
  }
  if (isEducation && (AMBIGUOUS_SEXUAL.test(spaced) || AMBIGUOUS_SEXUAL.test(spacedPlain))) return result("NORMAL", "ALLOW");

  // 3) Threats and sexual harassment: block (direct forms).
  if (sexualHit) {
    return result(evasion ? "FILTER_EVASION" : "SEXUAL_HARASSMENT", "BLOCK");
  }
  if (threatHit) return result("THREAT", "BLOCK");

  // 4) Abuse. Obfuscated severe hits are evasion attempts.
  if (severeHit) {
    if (evasion) return result("FILTER_EVASION", "BLOCK");
    return result("SEVERE_ABUSE", "BLOCK");
  }
  if (mildHit) {
    return result(evasion ? "FILTER_EVASION" : "MILD_ABUSE", "WARN");
  }

  // 5) Ambiguous sexual mention without directive/educational context.
  if (AMBIGUOUS_SEXUAL.test(spaced) || AMBIGUOUS_SEXUAL.test(spacedPlain)) return result("SEXUAL_EXPLICIT", "REVIEW");

  return result("NORMAL", "ALLOW");
}

// Redact anything that looks like a credential from an excerpt before it is
// stored in a security-event log (never persist real secrets from chat text).
export function redactSecrets(text) {
  return String(text || "")
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s/@]+(?::[^\s/@]*)?@[^\s/]+/gi, "[redacted-connection-string]")
    .replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/g, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/g, "[redacted]")
    .replace(/\bAQ\.[0-9A-Za-z_-]{10,}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted-long-token]")
    .slice(0, 200);
}

export const MODERATION_CATEGORIES = [
  "NORMAL", "MILD_ABUSE", "SEVERE_ABUSE", "SEXUAL_HARASSMENT", "SEXUAL_EXPLICIT",
  "THREAT", "PROMPT_INJECTION", "MALICIOUS_REQUEST", "FILTER_EVASION",
  "HACKING_CLAIM", "CREDENTIAL_THEFT_CLAIM", "DATA_BREACH_CLAIM",
  "SECURITY_THREAT", "SECRET_DISCLOSURE_REQUEST",
];
