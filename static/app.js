// Screens are chosen from the part of the address after "#", for example #/test/3.
// Taking a test and its results are in exam.js.
const page = document.getElementById("page");
const accountLink = document.getElementById("account-link");
let leaveScreen = () => {}; // stops timers belonging to the screen being left
let screenId = 0; // lets a slow reply notice that the user has moved on

// ---- Helpers ----

// h("p", { class: "muted" }, "text") creates an element. Text is never treated as HTML,
// so generated questions can't inject code into the page.
function h(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name.startsWith("on")) element.addEventListener(name.slice(2), value);
    else if (value === true) element.setAttribute(name, "");
    else if (value !== false && value != null) element.setAttribute(name, value);
  }
  element.append(...children.flat().filter((child) => child != null && child !== false));
  return element;
}

async function api(path, { method, body } = {}) {
  let response;
  try {
    response = await fetch(path.startsWith("/auth") ? path : "/api" + path, {
      method: method || (body === undefined ? "GET" : "POST"),
      ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new Error("Couldn't reach the site. Check your internet connection and try again.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const fallback = response.status === 422 ? "Some of the details aren't valid. Check them and try again." : "Something went wrong on our side. Please try again.";
    throw Object.assign(new Error(typeof data?.detail === "string" ? data.detail : fallback), { status: response.status });
  }
  return data;
}

function show(title, ...content) {
  document.title = `${title} – Mock Test Builder`;
  page.replaceChildren(...content.flat().filter(Boolean));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// Rounded down, so a score never looks like it reached the pass mark when it didn't.
const percent = (part, total) => `${Math.floor((100 * part) / total)}%`;
const passed = (correct, total, passPercent) => correct * 100 >= passPercent * total;
const neededToPass = (total, passPercent) => Math.ceil((passPercent * total) / 100);
const day = (iso) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const backLink = () => h("a", { class: "back", href: "#/" }, "← My tests");

// Lets CSS start each item of a list a moment after the one before it.
const staggered = (items) => items.map((item, i) => { item.style.setProperty("--i", i); return item; });

function toast(message) {
  document.querySelector(".toast")?.remove();
  const box = h("div", { class: "toast", role: "status" }, message);
  document.body.append(box);
  setTimeout(() => box.remove(), 2500);
}

let siteInfo; // the levels and settings, fetched once
const getSite = () => (siteInfo ??= api("/site").catch((error) => { siteInfo = undefined; throw error; }));

// A button that asks before doing something that can't be undone.
function confirmButton(label, title, detail, action, done) {
  const error = h("p", { class: "error", role: "alert" });
  const confirm = h("button", { class: "danger", onclick: async () => {
    confirm.disabled = true;
    try {
      await action();
      dialog.close();
      done();
    } catch (problem) {
      error.textContent = problem.message;
      confirm.disabled = false;
    }
  } }, label);
  const dialog = h("dialog", { "aria-label": title }, h("h2", { class: "flush" }, title), h("p", {}, detail), error,
    h("div", { class: "actions" }, h("button", { onclick: () => dialog.close() }, "Cancel"), confirm));
  return [h("button", { type: "button", class: "quiet", onclick: () => dialog.showModal() }, label), dialog];
}

// ---- Difficulty slider ----

// `questions` is a function, because the number can change while the slider is on the page.
function levelSlider(site, questions) {
  const { levels } = site;
  const range = (level) => (level.low === level.high ? `${level.low}%` : `${level.low}–${level.high}%`);
  // Same formula as scenario_count in prompts.py: the middle of the range, in whole questions.
  const scenarios = (level, total) => Math.floor((total * (level.low + level.high) + 100) / 200);

  const input = h("input", { type: "range", id: "difficulty", min: 0, max: levels.length - 1, step: 1 });
  input.value = levels.findIndex((level) => level.id === site.default_level);
  const names = staggered(levels.map((level, i) => h("span", { onclick: () => { input.value = i; draw(); } }, level.label)));
  const share = h("strong", { class: "number" });
  const about = h("span", { class: "muted" });
  const strip = h("div", { class: "level-strip", "aria-hidden": "true" });
  const key = h("p", { class: "level-key" });
  const samples = levels.map((level) => h("p", {}, level.sample));

  function draw() {
    const level = levels[input.value];
    const total = questions();
    const count = scenarios(level, total);
    input.setAttribute("aria-valuetext", `${level.label}, ${range(level)} scenario questions`);
    input.style.setProperty("--at", `${(100 * input.value) / (levels.length - 1)}%`);
    [names, samples].forEach((list) => list.forEach((item, i) => item.classList.toggle("chosen", i === Number(input.value))));
    share.textContent = `${range(level)} scenarios`;
    about.textContent = level.about;
    while (strip.children.length < total) strip.append(h("i"));
    while (strip.children.length > total) strip.lastChild.remove();
    [...strip.children].forEach((square, i) => square.classList.toggle("scenario", i < count));
    key.textContent = count === 0 ? `All ${total} questions ask directly.`
      : `${count} of ${total} questions ${count === 1 ? "describes" : "describe"} a situation. The other ${total - count === 1 ? "one asks" : `${total - count} ask`} directly.`;
  }

  input.addEventListener("input", draw);
  const element = h("div", { class: "level" },
    h("label", { for: "difficulty" }, "Difficulty"), input,
    h("div", { class: "level-names", "aria-hidden": "true" }, names),
    h("div", { class: "level-share" }, share, about),
    strip, key,
    h("div", { class: "level-samples" }, h("small", {}, "Sample question"), samples));
  draw();
  return { element, draw, chosen: () => levels[input.value].id };
}

// ---- Screen: welcome (signed out) ----

async function welcomeScreen(isCurrent, message) {
  accountLink.hidden = true;
  const site = await getSite();
  if (!isCurrent()) return;
  const error = h("p", { class: "error", role: "alert" }, message || "");
  const localButton = (name) => h("button", { class: "primary", onclick: async () => {
    try {
      await api(`/auth/local/${name}`, { method: "POST" });
      render();
    } catch (problem) {
      error.textContent = problem.message;
    }
  } }, `Sign in as test person ${name}`);
  const step = (image, title, detail) => h("li", {},
    h("img", { src: `img/${image}.svg`, alt: "", width: 320, height: 150 }), h("h3", {}, title), h("p", {}, detail));
  show("Free mock exams from any course",
    h("section", { class: "hero", "data-theme": "dark" }, h("div", {},
      h("h1", {}, "Turn your course into a timed mock exam"),
      h("p", { class: "lead" }, "Name your certification and course. Your own Claude chat writes the questions. This site times you, checks you against the pass mark and shows your weakest topics."),
      error,
      h("div", { class: "actions" }, site.local_sign_in
        ? [localButton("A"), localButton("B")]
        : h("a", { class: "button google", href: "/auth/login" }, h("img", { src: "img/google.svg", alt: "", width: 20, height: 20 }), "Sign in with Google")),
      h("p", { class: "muted" }, "Free to use. You also need a Claude account, and the free one works.")),
      levelSlider(site, () => 10).element),
    h("h2", {}, "How it works"),
    h("ol", { class: "how" },
      step("copy", "Copy a prompt", "The site prepares the exact message for your exam."),
      step("ask", "Send it to Claude", "Claude writes questions in the style of the real exam."),
      step("paste", "Paste the reply back", "A second round checks the answers, then your test is ready.")));
}

// ---- Screen: my tests ----

async function homeScreen(isCurrent) {
  const tests = await api("/tests");
  if (!isCurrent()) return;
  const { levels } = await getSite();
  if (!isCurrent()) return;
  const levelName = (t) => levels.find((level) => level.id === t.difficulty)?.label;
  const status = (t) => {
    if (t.status !== "ready") return "Not finished";
    if (t.in_progress) return "In progress";
    if (t.best_correct == null) return "Ready";
    const pass = passed(t.best_correct, t.question_count, t.pass_percent);
    return h("span", { class: pass ? "tag" : "tag missed" }, `${pass ? "Passed" : "Best"} ${percent(t.best_correct, t.question_count)}`);
  };
  show("My tests",
    h("h1", {}, "My tests"),
    !tests.length && h("div", { class: "empty" }, h("p", {}, "Your tests and scores will show up here. The first one takes six short steps, and each step tells you what to do.")),
    h("div", { class: "actions" }, h("a", { class: "button primary", href: "#/new" }, "Create a mock test")),
    tests.length > 0 && h("ul", { class: "rows" }, staggered(tests.map((t) =>
      h("li", {}, h("a", { href: `#/test/${t.id}` },
        h("span", {}, h("strong", {}, t.certification),
          h("span", { class: "muted" }, [t.title, levelName(t)].filter(Boolean).join(", "))),
        h("span", { class: "end" }, status(t), h("span", { class: "muted" }, day(t.created_at)))))))));
}

// ---- Screen: new test ----

async function newScreen(isCurrent) {
  const [site, earlier] = await Promise.all([getSite(), api("/tests")]);
  if (!isCurrent()) return;

  const field = (id, label, input, hint) => {
    input.id = input.name = id;
    const problem = h("p", { class: "problem", id: id + "-problem", hidden: true });
    input.setAttribute("aria-describedby", `${id}-problem ${id}-hint`);
    // Checked when leaving the field, not on every key. Fixing it clears the message at once.
    const check = () => {
      problem.hidden = input.checkValidity();
      problem.textContent = input.validationMessage;
      input.setAttribute("aria-invalid", !problem.hidden);
    };
    input.addEventListener("blur", check);
    input.addEventListener("input", () => problem.hidden || check());
    return h("div", { class: "field" }, h("label", { for: id }, label), input, problem, hint && h("p", { class: "muted", id: id + "-hint" }, hint));
  };
  const number = (min, max, value) => h("input", { type: "number", inputmode: "numeric", required: true, min, max, value });
  const suggestions = (id, values) => h("datalist", { id }, [...new Set(values)].map((value) => h("option", { value })));

  const certification = h("input", { required: true, maxlength: 200, list: "earlier-exams", autocomplete: "off" });
  const title = h("input", { required: true, maxlength: 200, list: "earlier-courses", autocomplete: "off" });
  const questionCount = number(5, 60, 10);
  const passPercent = number(1, 100, 70);
  const slider = levelSlider(site, () => Math.min(60, Math.max(5, Math.floor(questionCount.value) || 10)));
  questionCount.addEventListener("input", slider.draw);

  // The pass mark belongs to the course, so a second test for a course starts with the mark it already has.
  let passMarkTouched = false;
  passPercent.addEventListener("input", () => { passMarkTouched = true; });
  const reusePassMark = () => {
    const same = earlier.find((t) => t.certification === certification.value.trim() && t.title === title.value.trim());
    if (same && !passMarkTouched) passPercent.value = same.pass_percent;
  };
  [certification, title].forEach((input) => input.addEventListener("change", reusePassMark));

  const error = h("p", { class: "error", role: "alert" });
  const submitButton = h("button", { class: "primary" }, "Continue");

  async function create(event) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.target));
    submitButton.disabled = true;
    error.textContent = "";
    try {
      const { id } = await api("/tests", { body: {
        ...values,
        question_count: Number(values.question_count),
        duration_minutes: Number(values.duration_minutes),
        pass_percent: Number(values.pass_percent),
        difficulty: slider.chosen(),
      } });
      location.hash = `#/test/${id}`;
    } catch (problem) {
      if (problem.status === 401) return render();
      error.textContent = problem.message;
      submitButton.disabled = false;
    }
  }

  show("Create a mock test",
    backLink(),
    h("h1", {}, "Create a mock test"),
    h("form", { onsubmit: create },
      field("certification", "Which exam are you preparing for?", certification, "Use the exam's full name, for example Google Cloud Associate Data Practitioner."),
      field("title", "Which course are you taking?", title),
      suggestions("earlier-exams", earlier.map((t) => t.certification)),
      suggestions("earlier-courses", earlier.map((t) => t.title)),
      h("h2", {}, "What does the course cover?"),
      h("p", {}, "Fill in at least one of these. The section headings give the best questions."),
      field("outline", "Section headings", h("textarea", { maxlength: 20000 })),
      h("details", {}, h("summary", {}, "Where do I find these?"),
        h("p", {}, "Open your course page and find its content list. On Udemy it's called Course content. Select the section names, copy them and paste them here. Extra text such as video lengths does no harm.")),
      field("url", "Course link", h("input", { type: "url", maxlength: 2000, placeholder: "https://" }), "Claude will try to read the page. Some course sites don't allow that."),
      h("h2", {}, "How hard should it be?"),
      slider.element,
      h("div", { class: "trio" },
        field("question_count", "Questions", questionCount, "Start with 10. Very long tests can get cut off in a free Claude chat."),
        field("duration_minutes", "Minutes", number(5, 300, 20)),
        field("pass_percent", "Pass mark (%)", passPercent, "Look on the exam's official page. If it isn't published, aim for 70.")),
      h("details", { class: "field" }, h("summary", {}, "Add what you know about the exam format (optional)"),
        field("exam_format", "Exam format", h("input", { maxlength: 1000 }), "For example: multiple choice and choose-two questions.")),
      error,
      submitButton));
}

// ---- Screen: one test ----

async function testScreen(isCurrent, id) {
  const test = await api(`/tests/${id}`);
  if (!isCurrent()) return;
  if (test.status !== "ready") return guideScreen(isCurrent, test);
  const { levels } = await getSite();
  if (!isCurrent()) return;

  const error = h("p", { class: "error", role: "alert" });
  const unfinished = test.attempts.find((a) => !a.submitted_at);
  const finished = test.attempts.filter((a) => a.submitted_at);
  const score = (correct) => percent(correct, test.question_count);
  const didPass = (a) => passed(a.correct, test.question_count, test.pass_percent);
  const start = async (event) => {
    event.target.disabled = true;
    try {
      location.hash = `#/attempt/${(await api(`/tests/${id}/attempts`, { method: "POST" })).id}`;
    } catch (problem) {
      if (problem.status === 401) return render();
      error.textContent = problem.message;
      event.target.disabled = false;
    }
  };
  show(test.certification,
    backLink(),
    h("h1", {}, test.certification),
    h("p", { class: "muted" }, test.title),
    h("dl", { class: "facts" },
      fact("Difficulty", levels.find((level) => level.id === test.difficulty)?.label || "Not set"),
      fact("Questions", test.question_count),
      fact("Minutes", test.duration_minutes),
      fact("Pass mark", `${test.pass_percent}%`, passMarkButton(test))),
    test.note && h("p", {}, test.note),
    test.guide_url && h("p", {}, "Exam guide Claude used: ", h("a", { href: test.guide_url, target: "_blank", rel: "noopener noreferrer" }, new URL(test.guide_url).hostname)),
    h("p", { class: "muted" }, "Claude wrote these questions and can make mistakes. If an answer looks wrong, trust the official documentation."),
    h("div", { class: "actions" },
      unfinished
        ? h("a", { class: "button primary", href: `#/attempt/${unfinished.id}` }, "Continue test")
        : h("button", { class: "primary", onclick: start }, finished.length ? "Take it again" : "Start test"),
      deleteTestButton(test)),
    error,
    finished.length > 0 && [
      h("h2", {}, "Your progress"),
      h("dl", { class: "facts three" },
        fact("Best score", score(Math.max(...finished.map((a) => a.correct)))),
        fact("Latest score", score(finished[0].correct)),
        fact("Attempts passed", `${finished.filter(didPass).length} of ${finished.length}`)),
      h("h2", {}, "Past attempts"),
      h("ul", { class: "rows" }, staggered(finished.map((a) =>
        h("li", {}, h("a", { href: `#/attempt/${a.id}` },
          h("span", {}, h("strong", {}, day(a.submitted_at)), h("span", { class: "muted" }, `${a.correct} of ${test.question_count} correct`)),
          h("span", { class: "end" }, h("span", { class: didPass(a) ? "tag" : "tag missed" }, `${didPass(a) ? "Passed" : "Not passed"} ${score(a.correct)}`)))))))]);
}

const fact = (name, value, extra) => h("div", {}, h("dt", {}, name), h("dd", {}, value), extra);

function passMarkButton(test) {
  const input = h("input", { id: "new-pass-mark", type: "number", inputmode: "numeric", required: true, min: 1, max: 100, value: test.pass_percent });
  const error = h("p", { class: "error", role: "alert" });
  const save = h("button", { class: "primary" }, "Save");
  const submit = async (event) => {
    event.preventDefault();
    save.disabled = true;
    error.textContent = "";
    try {
      await api(`/tests/${test.id}/pass-mark`, { method: "PUT", body: { pass_percent: Number(input.value) } });
      dialog.close();
      toast("Pass mark saved");
      render();
    } catch (problem) {
      error.textContent = problem.message;
      save.disabled = false;
    }
  };
  const dialog = h("dialog", { "aria-labelledby": "pass-mark-title" }, h("form", { onsubmit: submit },
    h("h2", { id: "pass-mark-title", class: "flush" }, "Change the pass mark"),
    h("div", { class: "field" }, h("label", { for: "new-pass-mark" }, "Pass mark (%)"), input,
      h("p", { class: "muted" }, "This applies to all your tests for this course, including past attempts.")),
    error,
    h("div", { class: "actions" }, save, h("button", { type: "button", onclick: () => dialog.close() }, "Cancel"))));
  return [h("button", { class: "link", onclick: () => dialog.showModal(), "aria-label": "Change the pass mark" }, "Change"), dialog];
}

const deleteTestButton = (test) => confirmButton("Delete test", "Delete this test?", "Its questions and your scores will be deleted. This can't be undone.",
  () => api(`/tests/${test.id}`, { method: "DELETE" }), () => { toast("Test deleted"); location.hash = "#/"; });

// ---- Screen: the guided copy and paste, one action at a time ----
// Two rounds (write, then check) of three steps (copy, ask Claude, paste back) make six steps.

async function guideScreen(isCurrent, test) {
  const { prompt } = await api(`/tests/${test.id}/prompt`);
  if (!isCurrent()) return;
  const checking = test.status === "checking";
  const placeKey = `step-${test.id}-${test.status}`; // remembers the step if the page is reloaded
  let step = Number(sessionStorage.getItem(placeKey)) || 1;

  const goTo = (next) => {
    step = next;
    sessionStorage.setItem(placeKey, step);
    draw();
    scrollTo(0, 0);
    page.focus({ preventScroll: true });
  };
  const back = () => h("button", { type: "button", onclick: () => goTo(step - 1) }, "Back");
  const picture = (name) => h("img", { class: "picture", src: `img/${name}.svg`, alt: "", width: 320, height: 150 });
  const help = (...items) => h("section", { class: "help" }, h("h2", {}, "Need help?"),
    items.map(([question, answer]) => h("details", {}, h("summary", {}, question), h("p", {}, answer))));

  function copyStep() {
    const promptBox = h("textarea", { readonly: true, "aria-label": "Prompt" });
    promptBox.value = prompt;
    const byHand = h("div", { hidden: true },
      h("p", { role: "alert" }, "Your browser didn't allow automatic copying. Select all the text below, copy it, then continue."),
      promptBox,
      h("div", { class: "actions" }, h("button", { class: "primary", onclick: () => goTo(2) }, "I've copied it")));
    const copyButton = h("button", { class: "primary large", onclick: async () => {
      try {
        await navigator.clipboard.writeText(prompt);
        toast("Prompt copied");
        goTo(2);
      } catch {
        copyButton.hidden = true;
        byHand.hidden = false;
        promptBox.focus();
        promptBox.select();
      }
    } }, "Copy the prompt");
    return [
      h("h1", {}, checking ? "Copy the checking prompt" : "Copy the prompt"),
      picture("copy"),
      h("p", {}, checking
        ? `Your ${plural(test.question_count, "question")} are saved. Now a fresh Claude chat will answer them without seeing the answers. Questions where the two disagree get removed.`
        : "This is the message that tells Claude how to write your questions. You don't need to read or change it."),
      copyButton, byHand,
      checking && h("p", {}, h("button", { class: "link", onclick: skipCheck }, "Skip the check"), " (faster, but less reliable)"),
    ];
  }

  function askStep() {
    return [
      h("h1", {}, checking ? "Send it in another new chat" : "Send it to Claude"),
      picture("ask"),
      checking && h("p", {}, h("strong", {}, "Use a new chat, not the one from before."), " The first chat already knows its own answers."),
      h("ol", { class: "todo" },
        h("li", {}, h("a", { class: "button primary", href: "https://claude.ai/new", target: "_blank", rel: "noopener noreferrer" }, "Open a new Claude chat")),
        h("li", {}, h("strong", {}, "Paste and send."), " On a phone, press and hold the message box and choose Paste. On a computer, press Ctrl+V, or ⌘V on a Mac."),
        h("li", {}, h("strong", {}, "Wait until Claude stops writing."), " This can take a few minutes."),
        h("li", {}, h("strong", {}, "Copy the reply"), " with the copy button on the code block or under the message.")),
      h("div", { class: "actions" }, h("button", { class: "primary", onclick: () => goTo(3) }, "I've copied the reply"), back()),
      help(
        ["I don't have a Claude account", "Claude will ask you to sign in or create one when the chat opens. The free plan is enough."],
        ["Claude asked me a question", "Reply: \"Use your best judgement and send only the JSON.\""],
        ["Claude stopped partway", "Reply: \"Send the complete JSON again in one code block.\" If it keeps stopping, create a test with fewer questions."],
        ["I reached my message limit", "Claude shows when you can continue. Your place here is saved, so come back to this test from My tests."],
        ["I lost the prompt", "Press Back to copy it again."]),
    ];
  }

  function pasteStep() {
    const reply = h("textarea", { id: "reply", required: true });
    const error = h("p", { class: "error", role: "alert" });
    const send = h("button", { class: "primary" }, checking ? "Finish my test" : "Continue");
    const submit = async (event) => {
      event.preventDefault();
      send.disabled = true;
      error.textContent = "";
      try {
        await api(`/tests/${test.id}/reply`, { body: { reply: reply.value } });
        finishRound();
      } catch (problem) {
        if (problem.status === 409) return finishRound(); // already done in another tab
        error.textContent = problem.message;
        send.disabled = false;
      }
    };
    return [
      h("h1", {}, "Paste Claude's reply"),
      picture("paste"),
      h("form", { onsubmit: submit },
        h("div", { class: "field" }, h("label", { for: "reply" }, "Claude's whole reply"), reply),
        error,
        h("div", { class: "actions" }, send, back())),
      help(["It says the reply is incomplete", "Go back to the Claude chat and send: \"Send the complete JSON again in one code block.\" Copy the new reply, clear the box and paste it."],
        ["What should the reply look like?", checking ? "A block of text that starts with { \"checks\": and ends with }." : "A block of text that starts with { \"guide_url\": and ends with }."]),
    ];
  }

  function finishRound() {
    sessionStorage.removeItem(placeKey);
    if (!isCurrent()) return;
    scrollTo(0, 0);
    render();
  }

  async function skipCheck(event) {
    event.target.disabled = true;
    try {
      await api(`/tests/${test.id}/skip-check`, { method: "POST" });
    } catch (problem) {
      if (problem.status !== 409) {
        event.target.disabled = false;
        return event.target.after(h("span", { class: "error", role: "alert" }, " " + problem.message));
      }
    }
    finishRound();
  }

  function draw() {
    const overall = (checking ? 3 : 0) + step;
    show(`Step ${overall} of 6`,
      backLink(),
      h("p", { class: "place" }, h("span", {}, `Step ${overall} of 6: ${checking ? "check the answers" : "write the questions"}`), h("span", { class: "muted" }, test.certification)),
      h("progress", { max: 6, value: overall, "aria-label": "Progress" }),
      [copyStep, askStep, pasteStep][step - 1](),
      h("div", { class: "actions apart" }, deleteTestButton(test)));
  }
  draw();
}

// ---- Screen: account ----

async function accountScreen(isCurrent) {
  const me = await api("/me");
  if (!isCurrent()) return;
  const leave = () => { location.hash = "#/"; render(); };
  const error = h("p", { class: "error", role: "alert" });
  show("Account",
    backLink(),
    h("h1", {}, "Account"),
    h("p", {}, h("strong", {}, me.name), h("br"), me.email),
    h("button", { onclick: async () => {
      try {
        await api("/auth/logout", { method: "POST" });
        leave();
      } catch (problem) {
        error.textContent = problem.message;
      }
    } }, "Sign out"),
    error,
    h("h2", {}, "Delete account"),
    h("p", {}, "This removes your details, all your tests and your scores."),
    confirmButton("Delete my account", "Delete your account?", "All your tests and scores will be deleted. This can't be undone.",
      () => api("/me", { method: "DELETE" }), () => { localStorage.clear(); sessionStorage.clear(); leave(); }));
}

// ---- Router ----

async function render() {
  leaveScreen();
  leaveScreen = () => {};
  const mine = ++screenId;
  const isCurrent = () => mine === screenId;
  const [, name, id] = location.hash.split("/");
  // Only show loading shapes if it takes long enough to notice.
  const loading = setTimeout(() => {
    if (isCurrent()) page.replaceChildren(h("div", { class: "skeleton", role: "status", "aria-label": "Loading" }, h("div"), h("div"), h("div")));
  }, 200);
  const screens = { new: newScreen, test: testScreen, attempt: attemptScreen, account: accountScreen };
  try {
    if (accountLink.hidden) {
      await api("/me"); // throws 401 when signed out
      if (!isCurrent()) return;
      accountLink.hidden = false;
    }
    await (screens[name] || homeScreen)(isCurrent, id);
  } catch (error) {
    if (!isCurrent()) return;
    if (error.status === 401) {
      return await welcomeScreen(isCurrent, name === "signin-failed" ? "Google sign-in didn't finish. Please try again." : "").catch(showProblem);
    }
    showProblem(error);
  } finally {
    clearTimeout(loading);
  }

  function showProblem(error) {
    show("Problem", backLink(), h("h1", {}, "This page didn't load"), h("p", {}, error.message),
      h("button", { onclick: render }, "Try again"));
  }
}

addEventListener("hashchange", async () => {
  scrollTo(0, 0);
  await render();
  page.focus({ preventScroll: true });
});
render();
