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
const percent = (part, total) => `${Math.round((100 * part) / total)}%`;
const day = (iso) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const backLink = () => h("a", { class: "back", href: "#/" }, "← My tests");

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
  return [h("button", { class: "quiet-danger", onclick: () => dialog.showModal() }, label), dialog];
}

// ---- Screen: welcome (signed out) ----

async function welcomeScreen(message) {
  accountLink.hidden = true;
  const { local_sign_in } = await api("/site").catch(() => ({}));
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
    h("section", { class: "hero" },
      h("h1", {}, "Turn your course into a timed mock exam"),
      h("p", { class: "lead" }, "Name your certification and course. Your own Claude chat writes the questions, and this site times you, scores you and shows your weakest topics."),
      error,
      h("div", { class: "actions" }, local_sign_in
        ? [localButton("A"), localButton("B")]
        : h("a", { class: "button google", href: "/auth/login" }, h("img", { src: "img/google.svg", alt: "", width: 20, height: 20 }), "Sign in with Google")),
      h("p", { class: "muted" }, "Free to use. You also need a Claude account, and the free one works.")),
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
  const status = (t) => {
    if (t.status !== "ready") return "Not finished";
    if (t.in_progress) return "In progress";
    return t.best_correct == null ? "Ready" : `Best ${percent(t.best_correct, t.question_count)}`;
  };
  show("My tests",
    h("h1", {}, "My tests"),
    !tests.length && h("p", {}, "You don't have any tests yet. Your first one takes about six short steps, and each step tells you what to do."),
    h("a", { class: "button primary", href: "#/new" }, "Create a mock test"),
    tests.length > 0 && h("ul", { class: "rows" }, tests.map((t) =>
      h("li", {}, h("a", { href: `#/test/${t.id}` },
        h("span", {}, h("strong", {}, t.certification), h("span", { class: "muted" }, t.title)),
        h("span", { class: "end" }, status(t), h("span", { class: "muted" }, day(t.created_at))))))));
}

// ---- Screen: new test ----

function newScreen() {
  const field = (id, label, input, hint) => {
    input.id = input.name = id;
    if (hint) input.setAttribute("aria-describedby", id + "-hint");
    return h("div", { class: "field" }, h("label", { for: id }, label), input, hint && h("p", { class: "muted", id: id + "-hint" }, hint));
  };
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
      field("certification", "Which exam are you preparing for?", h("input", { required: true, maxlength: 200 }), "Use the exam's full name, for example Google Cloud Associate Data Practitioner."),
      field("title", "Which course are you taking?", h("input", { required: true, maxlength: 200 })),
      h("h2", {}, "What does the course cover?"),
      h("p", {}, "Fill in at least one of these. The section headings give the best questions."),
      field("outline", "Section headings", h("textarea", { maxlength: 20000 })),
      h("details", {}, h("summary", {}, "Where do I find these?"),
        h("p", {}, "Open your course page and find its content list. On Udemy it's called Course content. Select the section names, copy them and paste them here. Extra text such as video lengths does no harm.")),
      field("url", "Course link", h("input", { type: "url", maxlength: 2000, placeholder: "https://" }), "Claude will try to read the page. Some course sites don't allow that."),
      h("h2", {}, "Your test"),
      h("div", { class: "pair" },
        field("question_count", "Questions", h("input", { type: "number", required: true, min: 5, max: 60, value: 10 })),
        field("duration_minutes", "Minutes", h("input", { type: "number", required: true, min: 5, max: 300, value: 20 }))),
      h("p", { class: "muted" }, "Start with 10 questions. Very long tests can get cut off in a free Claude chat."),
      field("exam_format", "Anything you know about the exam format (optional)", h("input", { maxlength: 1000 }), "For example: multiple choice and choose-two, based on scenarios."),
      error,
      submitButton));
}

// ---- Screen: one test ----

async function testScreen(isCurrent, id) {
  const test = await api(`/tests/${id}`);
  if (!isCurrent()) return;
  if (test.status !== "ready") return guideScreen(isCurrent, test);

  const error = h("p", { class: "error", role: "alert" });
  const unfinished = test.attempts.find((a) => !a.submitted_at);
  const finished = test.attempts.filter((a) => a.submitted_at);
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
    h("p", {}, `${plural(test.question_count, "question")}, ${plural(test.duration_minutes, "minute")}`),
    test.note && h("p", {}, test.note),
    test.guide_url && h("p", {}, "Exam guide Claude used: ", h("a", { href: test.guide_url, target: "_blank", rel: "noopener noreferrer" }, new URL(test.guide_url).hostname)),
    h("p", { class: "muted" }, "Claude wrote these questions and can make mistakes. If an answer looks wrong, trust the official documentation."),
    h("div", { class: "actions" },
      unfinished
        ? h("a", { class: "button primary", href: `#/attempt/${unfinished.id}` }, "Continue test")
        : h("button", { class: "primary", onclick: start }, finished.length ? "Take it again" : "Start test"),
      deleteTestButton(test)),
    error,
    finished.length > 0 && [h("h2", {}, "Past attempts"), h("ul", { class: "rows" }, finished.map((a) =>
      h("li", {}, h("a", { href: `#/attempt/${a.id}` },
        h("strong", {}, day(a.submitted_at)),
        h("span", { class: "end" }, `${a.correct} of ${test.question_count}, ${percent(a.correct, test.question_count)}`)))))]);
}

const deleteTestButton = (test) => confirmButton("Delete test", "Delete this test?", "Its questions and your scores will be deleted. This can't be undone.",
  () => api(`/tests/${test.id}`, { method: "DELETE" }), () => { location.hash = "#/"; });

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
      return welcomeScreen(name === "signin-failed" ? "Google sign-in didn't finish. Please try again." : "");
    }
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
