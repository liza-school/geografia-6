// Наскрізна перевірка конспекту у справжньому Chrome через DevTools Protocol.
//
//   node tools/check.js                      (відкриє index.html через file://)
//   node tools/check.js http://127.0.0.1:8000/
//
// Перевіряє: сторінки малюються, питання всіх типів зараховуються,
// прогрес пишеться в localStorage, у консолі немає помилок.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const PARAGRAPHS = Array.from({ length: 25 }, (_, i) => "p" + String(i + 1).padStart(2, "0"));
const NEW_PARAGRAPHS = PARAGRAPHS.slice(6);
const STORY_PARAGRAPHS = PARAGRAPHS.slice(21);
const lessonData = [];
// Node vm читає чинний формат COURSE.addLesson без змін рушія.
for (const id of PARAGRAPHS) {
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "js", "lessons", id + ".js"), "utf8"), {
    COURSE: { addLesson: (lesson) => lessonData.push(lesson) },
  });
}

const PORT = 9334;
const TARGET =
  process.argv[2] || "file:///" + path.resolve(__dirname, "..", "index.html").replace(/\\/g, "/");

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
].filter(Boolean);

const chromePath = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!chromePath) {
  console.error("Chrome не знайдено. Вкажи шлях у змінній CHROME_PATH.");
  process.exit(1);
}

const chrome = spawn(chromePath, [
  "--headless=new",
  "--remote-debugging-port=" + PORT,
  "--user-data-dir=" + path.join(os.tmpdir(), "geo-check-" + Date.now()),
  "--no-first-run",
  "--disable-gpu",
  "about:blank",
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const failures = [];

function expect(name, condition, detail) {
  console.log((condition ? "  ok    " : "  ПРОВАЛ") + "  " + name + (detail ? "  " + detail : ""));
  if (!condition) failures.push(name + " " + (detail || ""));
}

async function browserWs() {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const response = await fetch("http://127.0.0.1:" + PORT + "/json/version");
      return (await response.json()).webSocketDebuggerUrl;
    } catch (e) {
      await sleep(250);
    }
  }
  throw new Error("Chrome не піднявся");
}

function connect(url) {
  const ws = new WebSocket(url);
  const waiting = new Map();
  const events = [];
  let seq = 0;
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && waiting.has(message.id)) {
      const slot = waiting.get(message.id);
      waiting.delete(message.id);
      message.error ? slot.reject(new Error(JSON.stringify(message.error))) : slot.resolve(message.result);
    } else if (message.method) {
      events.push(message);
    }
  });
  const open = new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
  });
  const send = (method, params, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params: params || {}, sessionId }));
    });
  return { send, open, events };
}

(async () => {
  const cdp = connect(await browserWs());
  await cdp.open;
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const call = (method, params) => cdp.send(method, params, sessionId);

  await call("Runtime.enable");
  await call("Log.enable");
  await call("Page.enable");
  await call("Page.navigate", { url: TARGET });
  await sleep(1500);

  const evaluate = async (expression) => {
    const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails.exception));
    return result.result.value;
  };

  const go = (hash) =>
    evaluate("(async () => { location.hash = '" + hash + "'; await new Promise(r => setTimeout(r, 300)); return document.querySelectorAll('.block').length; })()");

  const cards = await evaluate("document.querySelectorAll('.card').length");
  expect("головна намалювалась", cards === PARAGRAPHS.length + 1, "карток: " + cards);

  for (const id of [...PARAGRAPHS, "test"]) {
    const blocks = await go("#/l/" + id);
    expect("сторінка " + id + " намалювалась", blocks > 5, "блоків: " + blocks);
  }

  // правило проєкту: у кожному параграфі є врізка про Черкащину, про Україну та приклади з життя
  for (const id of PARAGRAPHS) {
    await go("#/l/" + id);
    const local = await evaluate(
      "document.querySelectorAll('.block.cherkasy').length + '/' + document.querySelectorAll('.block.ukraine').length" +
        " + '/' + document.querySelectorAll('.block.life').length" +
        " + '/' + document.querySelectorAll('.block.game').length"
    );
    expect("у " + id + " є врізки «Черкащина», «Україна», «з життя», «з гри»", local === "1/1/1/1", local);

    // головний закон: простих прикладів має бути щонайменше три
    const examples = await evaluate("document.querySelectorAll('.block.life li').length");
    expect("у " + id + " не менше трьох прикладів з життя", examples >= 3, "прикладів: " + examples);
  }
  // з § 5 додалися ще дві наскрізні врізки: Гоґвортс і стайня
  for (const id of PARAGRAPHS.slice(4)) {
    await go("#/l/" + id);
    const extra = await evaluate(
      "document.querySelectorAll('.block.potter').length + '/' + document.querySelectorAll('.block.horse').length"
    );
    expect("у " + id + " є врізки «Гоґвортс» і «коні»", extra === "1/1", extra);
  }

  // знайдені помилки підручника показані на сторінці, а не загублені в чаті
  const errata = JSON.parse(fs.readFileSync(path.join(__dirname, "errata.json"), "utf8"));
  for (const id of Object.keys(errata).filter((key) => !key.startsWith("_"))) {
    await go("#/l/" + id);
    const shown = await evaluate("document.querySelectorAll('.block.errata').length");
    expect(
      "у " + id + " показані всі знайдені помилки підручника",
      shown >= errata[id].length,
      "блоків: " + shown + ", у реєстрі: " + errata[id].length
    );
  }

  // правило проєкту: головне з підручника не загублено
  const coverage = JSON.parse(fs.readFileSync(path.join(__dirname, "coverage.json"), "utf8"));
  for (const id of Object.keys(coverage).filter((key) => !key.startsWith("_"))) {
    await go("#/l/" + id);
    const text = String(await evaluate("document.getElementById('app').textContent")).toLowerCase();
    const missing = coverage[id].filter((needle) => !text.includes(needle));
    expect("у " + id + " присутній увесь обовʼязковий зміст", missing.length === 0, missing.join(", "));
  }

  // малюнки з підручника справді вантажаться
  for (const id of PARAGRAPHS) {
    await go("#/l/" + id);
    const imgs = await evaluate(
      "(async () => { const list = [...document.images];" +
        " await Promise.all(list.map(i => i.complete ? null : new Promise(r => { i.onload = r; i.onerror = r; })));" +
        " return list.length + '/' + list.filter(i => i.naturalWidth > 0).length; })()"
    );
    const [total, loaded] = String(imgs).split("/");
    expect("малюнки в " + id + " відкриваються", total > 0 && total === loaded, imgs);
  }

  // Перевіряємо завдання § 7–25 через DOM-контроли та ключі прогресу.
  for (const lesson of lessonData.filter((item) => NEW_PARAGRAPHS.includes(item.id))) {
    await go("#/l/" + lesson.id);
    const questions = lesson.blocks.filter((b) => ["quiz", "multi", "order", "input"].includes(b.type));
    const QUESTION_COUNTS = { p08: 11, p18: 10, p19: 10, p20: 10, p21: 10, p22: 10, p23: 10, p24: 10, p25: 10 };
    const expectedQuestions = QUESTION_COUNTS[lesson.id] || 8;
    expect("у " + lesson.id + " рівно " + expectedQuestions + " завдань з унікальними id",
      questions.length === expectedQuestions && new Set(questions.map((b) => b.id)).size === expectedQuestions,
      "завдань: " + questions.length);
    expect("у " + lesson.id + " є всі чотири типи завдань",
      new Set(questions.map((b) => b.type)).size === 4);
    for (const [index, question] of questions.entries()) {
      if (STORY_PARAGRAPHS.includes(lesson.id)) {
        const feedback = await evaluate(`(() => {
          const q = ${JSON.stringify(question)};
          const b = document.querySelectorAll('.block.quiz,.block.multi,.block.order,.block.input')[${index}];
          const options = [...b.querySelectorAll('.option')];
          if (q.type === 'quiz') options.find((_, i) => i !== q.answer).click();
          if (q.type === 'multi') {
            options.find((_, i) => !q.answers.includes(i)).click();
            b.querySelector('.btn').click();
          }
          if (q.type === 'input') {
            b.querySelector('.answer-input').value = 'помилкова відповідь';
            b.querySelector('.btn').click();
          }
          if (q.type === 'order') {
            [...b.querySelectorAll('.chip')].find(c => c.textContent === q.items[1]).click();
          }
          const message = b.querySelector('.verdict');
          const key = ${JSON.stringify(lesson.id + ":" + question.id)};
          const stored = JSON.parse(localStorage.getItem('geo6.v1') || '{"done":{}}');
          return Boolean(q.wrong && message.classList.contains('no') && message.textContent.includes(q.wrong)
            && !stored.done[key] && !b.querySelector('.right'));
        })()`);
        expect(lesson.id + "/" + question.id + " показує підказку й чекає на нову спробу", feedback);
      }
      const verdict = await evaluate(
        "(async () => { const q = " + JSON.stringify(question) + ";" +
        " const b = document.querySelectorAll('.block.quiz,.block.multi,.block.order,.block.input')[" + index + "];" +
        " if (q.type === 'quiz') b.querySelectorAll('.option')[q.answer].click();" +
        " if (q.type === 'multi') { for (const answer of q.answers) b.querySelectorAll('.option')[answer].click(); b.querySelector('.btn').click(); }" +
        " if (q.type === 'input') { b.querySelector('.answer-input').value = q.accept[0]; b.querySelector('.btn').click(); }" +
        " if (q.type === 'order') { for (const item of q.items) { [...b.querySelectorAll('.chip')].find(c => c.textContent.startsWith(item)).click(); } }" +
        " await new Promise(r => setTimeout(r, 50)); const message = b.querySelector('.verdict');" +
        " return { state: message.className + '|' + b.querySelector('.done-mark').textContent," +
        " explained: Boolean(q.explain && message.textContent.includes(q.explain)) }; })()"
      );
      expect(lesson.id + "/" + question.id + " зараховує правильну відповідь", verdict.state === "verdict ok|✓", verdict.state);
      if (STORY_PARAGRAPHS.includes(lesson.id)) {
        expect(lesson.id + "/" + question.id + " показує пояснення", verdict.explained);
      }
    }
    const completed = await evaluate("JSON.parse(localStorage.getItem('geo6.v1')).done");
    expect("усі відповіді " + lesson.id + " збережені в прогресі",
      questions.every((q) => completed[lesson.id + ":" + q.id]));
  }

  // Через наявне CDP-підключення перевіряємо читання нових уроків на телефоні.
  await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  for (const id of NEW_PARAGRAPHS) {
    await go("#/l/" + id);
    const overflow = await evaluate("document.documentElement.scrollWidth > window.innerWidth");
    expect(id + " не має горизонтального прокручування на телефоні", !overflow);
    if (process.env.GEO_CHECK_SCREENSHOTS) {
      fs.mkdirSync(process.env.GEO_CHECK_SCREENSHOTS, { recursive: true });
      const shot = await call("Page.captureScreenshot", { captureBeyondViewport: false });
      fs.writeFileSync(path.join(process.env.GEO_CHECK_SCREENSHOTS, id + "-phone.png"), Buffer.from(shot.data, "base64"));
    }
  }
  await call("Emulation.setDeviceMetricsOverride", { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false });
  if (process.env.GEO_CHECK_SCREENSHOTS) {
    await go("#/l/p12");
    const shot = await call("Page.captureScreenshot", { captureBeyondViewport: false });
    fs.writeFileSync(path.join(process.env.GEO_CHECK_SCREENSHOTS, "p12-desktop.png"), Buffer.from(shot.data, "base64"));
  }

  // одна відповідь: клік по правильному варіанту
  await go("#/l/p01");
  const quiz = await evaluate(
    "(async () => { const b = document.querySelector('.block.quiz'); b.querySelectorAll('.option')[0].click();" +
      " await new Promise(r => setTimeout(r, 50)); return b.querySelector('.verdict').className + '|' + b.querySelector('.done-mark').textContent; })()"
  );
  expect("quiz зараховує правильну відповідь", quiz === "verdict ok|✓", quiz);

  const quizWrong = await evaluate(
    "(async () => { const b = document.querySelectorAll('.block.quiz')[1]; b.querySelectorAll('.option')[0].click();" +
      " await new Promise(r => setTimeout(r, 50)); return b.querySelector('.verdict').className; })()"
  );
  expect("quiz не зараховує хибну відповідь", quizWrong === "verdict no", quizWrong);

  // кілька відповідей
  const multi = await evaluate(
    "(async () => { const b = document.querySelector('.block.multi'); const opts = b.querySelectorAll('.option');" +
      " opts[1].click(); opts[2].click(); b.querySelector('.btn').click(); await new Promise(r => setTimeout(r, 50));" +
      " return b.querySelector('.verdict').className + '|' + b.querySelector('.done-mark').textContent; })()"
  );
  expect("multi зараховує повний набір", multi === "verdict ok|✓", multi);

  // впиши відповідь
  const input = await evaluate(
    "(async () => { const b = document.querySelector('.block.input'); const f = b.querySelector('.answer-input');" +
      " f.value = '  Екологічні.  '; b.querySelector('.btn').click(); await new Promise(r => setTimeout(r, 50));" +
      " return b.querySelector('.verdict').className + '|' + b.querySelector('.done-mark').textContent; })()"
  );
  expect("input приймає відповідь без огляду на регістр, пробіли й крапку", input === "verdict ok|✓", input);

  // послідовність
  await go("#/l/p03");
  const order = await evaluate(
    "(async () => { const b = document.querySelector('.block.order');" +
      " for (let step = 0; step < 5; step++) { const chips = [...b.querySelectorAll('.chip')];" +
      "   const want = b.querySelectorAll('.slot')[step].textContent; void want;" +
      "   const correct = ['Піфагор','Геродот','Арістотель','Ератосфен','Птолемей'][step];" +
      "   chips.find(c => c.textContent.startsWith(correct)).click(); await new Promise(r => setTimeout(r, 30)); }" +
      " return b.querySelector('.verdict').className + '|' + b.querySelector('.done-mark').textContent; })()"
  );
  expect("order зараховує правильну послідовність", order === "verdict ok|✓", order);

  const stored = await evaluate("(() => { try { return localStorage.getItem('geo6.v1') || 'null'; } catch (e) { return 'SecurityError'; } })()");
  expect("прогрес пишеться в localStorage", stored !== "null" && stored !== "SecurityError", String(stored).slice(0, 80));

  const mini = await evaluate("document.getElementById('progressMini').textContent");
  expect("лічильник угорі рахує", /^[1-9]/.test(mini), mini);

  const errors = cdp.events
    .filter((event) => event.method === "Log.entryAdded" && event.params.entry.level === "error")
    .map((event) => event.params.entry.text);
  errors.push(...cdp.events.filter((event) => event.method === "Runtime.exceptionThrown")
    .map((event) => event.params.exceptionDetails.text));
  expect("у консолі немає помилок", errors.length === 0, errors.join(" | "));

  chrome.kill();
  if (failures.length) {
    console.error("\nПровалів: " + failures.length);
    process.exit(1);
  }
  console.log("\nУсе гаразд.");
  process.exit(0);
})().catch((error) => {
  console.error(error);
  chrome.kill();
  process.exit(1);
});
