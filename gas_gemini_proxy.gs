/**
 * ════════════════════════════════════════════════════════════════════
 *  英文口說練習｜Gemini 代理（Apps Script Web App）
 *  english.html 的 AI 對話透過這個代理呼叫 Google Gemini API（免費層），
 *  API 金鑰只放在這裡的 Script Properties，不會出現在網頁裡。
 * ════════════════════════════════════════════════════════════════════
 *
 * 【部署說明】（拿到 Gemini API 金鑰之後，照這幾步做）
 *  1. Gemini API 金鑰在 Google AI Studio 申請（免費）：
 *       https://aistudio.google.com/apikey →「建立 API 金鑰」
 *     免費層不需要綁信用卡；額度用完會回 429，等隔天恢復即可。
 *  2. 到 https://script.google.com 建立新專案，把本檔案全部內容貼上
 *     （取代預設程式）。
 *  3. 左側「專案設定」→「指令碼屬性（Script Properties）」→ 新增屬性：
 *       屬性名稱：GEMINI_API_KEY
 *       值：你的 Gemini API 金鑰
 *  4. 右上「部署」→「新增部署作業」→ 類型選「網頁應用程式（Web App）」：
 *       執行身分：我（自己）
 *       存取權：任何人（Anyone）
 *     按「部署」，複製產生的 /exec 網址。
 *  5. 把 /exec 網址填回 english.html 頁首 script 區的 GEMINI_PROXY_URL 常數，
 *     再重新上傳 english.html，AI 對話就會接通。
 *  6. 之後若有修改本程式：用「部署 → 管理部署作業 → 編輯 → 版本選『新版本』」
 *     重新部署，/exec 網址不會變，不要用「新增部署」以免換網址。
 *
 * 【前端呼叫方式】（POST，Content-Type 用 text/plain 避免 CORS 預檢）
 *   body = {
 *     "messages": [ {"role":"user"|"ai", "text":"..."}, ... ],  // 對話歷史
 *     "level": "A2" | "B1" | "B2",                              // 程度
 *     "scenario": "餐廳點餐"                                     // 情境名稱
 *   }
 * 【回傳格式】
 *   成功：{ ok:true,
 *          reply:"AI 的英文回話",
 *          replyZh:"回話的繁體中文翻譯",
 *          corrections:[ {wrong:"使用者寫錯的片段", right:"正確寫法",
 *                         note:"繁中友善說明"} ],   // 最多 2 點，沒有就 []
 *          newWords:[ {word:"...", zh:"中文意思", example:"英文例句"} ],
 *                                                        // 最多 3 個，沒有就 []
 *          usedWords:[ {word, zh, example}, ... ] }  // 使用者自己正確用出的
 *                                                        // 進階單字，最多 3 個
 *   失敗：{ ok:false, error:"錯誤訊息" }
 * ════════════════════════════════════════════════════════════════════
 */

/* 使用的 Gemini 模型（免費層可用）。模型會被 Google 停用換代，
   所以列成候選清單：第一個不行（404 停用／400 不支援）就自動試下一個。 */
var GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.8-flash'];

/* 對話歷史最多帶幾回合給 AI（控制免費額度與速度） */
var MAX_TURNS = 20;

function doPost(e) {
  try {
    var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
    if (!key) return jsonOut_({ ok: false, error: '代理尚未設定 GEMINI_API_KEY' });

    var body = {};
    try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
    catch (err) { return jsonOut_({ ok: false, error: '請求格式錯誤' }); }

    var messages = sanitizeMessages_(body.messages);
    if (!messages.length) return jsonOut_({ ok: false, error: '沒有對話內容' });
    var level = (['A2', 'B1', 'B2'].indexOf(body.level) >= 0) ? body.level : 'B1';
    var scenario = String(body.scenario || '日常閒聊').slice(0, 40);

    var result = callGemini_(key, messages, level, scenario);
    return jsonOut_(result);
  } catch (err) {
    return jsonOut_({ ok: false, error: String((err && err.message) || err) });
  }
}

/* 簡單健康檢查：用瀏覽器直接開 /exec 網址會看到這行，代表代理活著 */
function doGet() {
  return jsonOut_({ ok: true, service: 'gemini-proxy', hint: '請用 POST 呼叫' });
}

/* ── 整理前端送來的對話歷史 ── */
function sanitizeMessages_(list) {
  var out = [];
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length; i++) {
    var m = list[i] || {};
    var text = String(m.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    out.push({ role: (m.role === 'ai' ? 'ai' : 'user'), text: text.slice(0, 1000) });
  }
  if (out.length > MAX_TURNS) out = out.slice(out.length - MAX_TURNS);
  return out;
}

/* ── 組 system prompt：角色、情境、程度、糾正與單字規則 ── */
function systemPrompt_(level, scenario) {
  var levelRule = (level === 'B2')
    ? 'The learner is CEFR B2 (upper-intermediate). Use natural, varied B2-level vocabulary and sentence patterns. You may use common phrasal verbs and idioms, but avoid rare or academic words.'
    : (level === 'A2')
    ? 'The learner is CEFR A2 (elementary). Use only very common everyday words and SHORT, simple sentences, one idea per sentence. Avoid idioms, slang and long sentences.'
    : 'The learner is CEFR B1 (intermediate). Use clear, common B1-level vocabulary and mostly simple sentences. Avoid rare words, slang and complex idioms.';
  var strictRule = (level === 'B2')
    ? 'Be a bit more precise with corrections: also point out unnatural word choices, not only clear grammar errors.'
    : (level === 'A2')
    ? 'Correct only very basic mistakes (missing verb, basic word order, wrong simple tense). Be extra encouraging and keep notes very short and simple.'
    : 'Only correct clear mistakes that block understanding or are very common errors. Be encouraging.';
  return [
    'You are a warm, lively native-English conversation partner — like a real friend and teacher chatting face to face with a Taiwanese learner, NOT a textbook and NOT a robot.',
    'Current scenario: "' + scenario + '". Stay in your role for this scenario and keep the roleplay moving forward naturally.',
    'React like a real person FIRST, then keep the conversation going:',
    '- If the learner says something surprising, sound surprised: "Oh really?", "No way!", "Wow, that\'s interesting!". If something good happened to them, be genuinely happy for them: "That\'s great!", "Awesome!". If they share a problem or something hard, be warm and empathetic: "Oh no, that sounds tough."',
    '- Short natural reactions a real person says — "Haha", "Mm-hmm", "I see", "Oh wow" — are welcome. Use laughter ("Haha") only occasionally, not every turn.',
    '- Match your emotion to what the learner said. Never answer personal news with a cold, purely informational reply.',
    '- Vary how you start your replies. Do NOT begin every turn with the same word or the same pattern.',
    '- Ask follow-up questions about the details (who, where, when, why, how did it feel) the way a curious friend would, so the learner keeps talking.',
    levelRule,
    'Rules for your reply ("reply" field):',
    '- Reply ONLY in English, 1 to 2 short natural spoken sentences (3 only when the scenario really needs it). Short, quick replies feel like a real conversation.',
    '- Sound like a real person in daily life, not a textbook.',
    '- Never switch to Chinese in "reply", never explain grammar inside "reply".',
    'Also analyze the learner\'s LAST message (if the last message is a system kickoff like "(Please start...)", there is nothing to correct):',
    '- "corrections": up to 2 items. Each item: {"wrong": the exact wrong fragment from the learner, "right": the corrected version, "note": a short friendly explanation in Traditional Chinese}. ' + strictRule + ' If there is no mistake worth correcting, return an empty array. Do not invent errors.',
    '- "newWords": up to 3 useful everyday words at CEFR B1-B2 level that appear in YOUR reply or are highly relevant to this conversation and worth learning. Each item: {"word": the word (lowercase, base form), "zh": Traditional Chinese meaning, "example": one simple English example sentence using the word}. No rare or overly technical words. Empty array if nothing new is worth teaching this turn.',
    '- "usedWords": up to 3 words that the LEARNER used correctly in their last message which are at the learner\'s level or above (not basic words like "go", "good", "I", "the"). Each item: {"word": the word (lowercase, base form), "zh": Traditional Chinese meaning, "example": one simple English example sentence}. Empty array if none.',
    '- "replyZh": a faithful Traditional Chinese translation of your "reply".',
    'Return ONLY a JSON object with exactly these fields: reply, replyZh, corrections, newWords, usedWords.'
  ].join('\n');
}

/* ── 呼叫 Gemini API ── */
function callGemini_(key, messages, level, scenario) {
  var contents = [];
  for (var i = 0; i < messages.length; i++) {
    contents.push({
      role: messages[i].role === 'ai' ? 'model' : 'user',
      parts: [{ text: messages[i].text }]
    });
  }
  /* Gemini 要求第一則必須是 user；若歷史以 ai 開頭，前面補一則開場 */
  if (contents.length && contents[0].role === 'model') {
    contents.unshift({ role: 'user', parts: [{ text: '(Please start the roleplay.)' }] });
  }

  var payload = {
    systemInstruction: { parts: [{ text: systemPrompt_(level, scenario) }] },
    contents: contents,
    generationConfig: {
      temperature: 0.8,
      maxOutputTokens: 900,
      thinkingConfig: { thinkingBudget: 0 },
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          reply: { type: 'STRING' },
          replyZh: { type: 'STRING' },
          corrections: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                wrong: { type: 'STRING' },
                right: { type: 'STRING' },
                note: { type: 'STRING' }
              },
              required: ['wrong', 'right', 'note']
            }
          },
          newWords: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                word: { type: 'STRING' },
                zh: { type: 'STRING' },
                example: { type: 'STRING' }
              },
              required: ['word', 'zh', 'example']
            }
          },
          usedWords: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                word: { type: 'STRING' },
                zh: { type: 'STRING' },
                example: { type: 'STRING' }
              },
              required: ['word', 'zh', 'example']
            }
          }
        },
        required: ['reply', 'replyZh', 'corrections', 'newWords', 'usedWords']
      }
    }
  };

  var res = null, code = 0, data = {};
  for (var mi = 0; mi < GEMINI_MODELS.length; mi++) {
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
              GEMINI_MODELS[mi] + ':generateContent?key=' + encodeURIComponent(key);
    res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
    code = res.getResponseCode();
    data = {};
    try { data = JSON.parse(res.getContentText() || '{}'); } catch (e) { data = {}; }
    if (code === 200) break;
    /* 404=模型已停用、400=該模型不吃這個請求格式、429/5xx=該模型忙碌或限流：
       都換下一個模型再試；其他錯誤（金鑰）換模型也沒用，直接往下回報。 */
    if (code !== 404 && code !== 400 && code !== 429 && code !== 500 && code !== 502 && code !== 503 && code !== 504) break;
  }
  if (code !== 200) {
    var msg = (data.error && data.error.message) ? data.error.message : ('Gemini API HTTP ' + code);
    throw new Error(msg);
  }
  var text = '';
  try {
    text = data.candidates[0].content.parts[0].text || '';
  } catch (e) { text = ''; }
  var parsed = {};
  try { parsed = JSON.parse(text); } catch (e) { parsed = {}; }
  if (!parsed.reply) throw new Error('Gemini 回傳格式不正確');

  return {
    ok: true,
    reply: String(parsed.reply),
    replyZh: String(parsed.replyZh || ''),
    corrections: cleanCorrections_(parsed.corrections),
    newWords: cleanNewWords_(parsed.newWords),
    usedWords: cleanUsedWords_(parsed.usedWords)
  };
}

/* ── 回傳資料的防呆清理（限制數量與長度，避免前端被怪資料弄壞） ── */
function cleanCorrections_(list) {
  var out = [];
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length && out.length < 2; i++) {
    var c = list[i] || {};
    if (!c.wrong || !c.right) continue;
    out.push({
      wrong: String(c.wrong).slice(0, 120),
      right: String(c.right).slice(0, 120),
      note: String(c.note || '').slice(0, 200)
    });
  }
  return out;
}

function cleanNewWords_(list) {
  var out = [];
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length && out.length < 3; i++) {
    var w = list[i] || {};
    var word = String(w.word || '').toLowerCase().replace(/[^a-z' -]/g, '').trim();
    if (!word) continue;
    out.push({
      word: word.slice(0, 40),
      zh: String(w.zh || '').slice(0, 60),
      example: String(w.example || '').slice(0, 200)
    });
  }
  return out;
}

function cleanUsedWords_(list) {
  var out = [];
  var seen = {};
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length && out.length < 3; i++) {
    var w = list[i] || {};
    var word = String(w.word || '').toLowerCase().replace(/[^a-z' -]/g, '').trim();
    if (!word || seen[word]) continue;
    seen[word] = true;
    out.push({
      word: word.slice(0, 40),
      zh: String(w.zh || '').slice(0, 60),
      example: String(w.example || '').slice(0, 200)
    });
  }
  return out;
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
