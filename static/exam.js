// Taking a test, and its results. Uses the helpers in app.js.

// ---- Screen: taking a test ----

async function attemptScreen(isCurrent, id) {
  const attempt = await api(`/attempts/${id}`);
  if (!isCurrent()) return;
  if (attempt.submitted_at) return resultScreen(attempt);

  // Answers are saved in this browser after every tap, so a refresh loses nothing.
  const storageKey = `attempt-${id}`;
  const saved = JSON.parse(localStorage.getItem(storageKey) || "null") || { answers: {}, flags: {}, index: 0 };
  const save = () => localStorage.setItem(storageKey, JSON.stringify(saved));
  const { questions } = attempt;
  const endsAt = Date.parse(attempt.started_at) + attempt.duration_minutes * 60_000;

  const timer = h("span", { class: "timer", role: "timer" });
  const position = h("span", {});
  const questionBox = h("div");
  const map = h("div", { class: "map" });
  const error = h("p", { class: "error", role: "alert" });
  const previous = h("button", { onclick: () => goTo(saved.index - 1) }, "Previous");
  const next = h("button", { class: "primary", onclick: () => goTo(saved.index + 1) }, "Next");
  const flag = h("button", { onclick: toggleFlag }, "Flag for review");
  const finish = h("button", { onclick: askToFinish }, "Finish test");
  const dialogText = h("p");
  const dialog = h("dialog", { "aria-labelledby": "finish-title" },
    h("h2", { id: "finish-title", class: "flush" }, "Finish this test?"), dialogText,
    h("div", { class: "actions" },
      h("button", { onclick: () => dialog.close() }, "Keep going"),
      h("button", { class: "primary", onclick: () => { dialog.close(); submit(); } }, "Finish and see score")));

  const answered = (q) => (saved.answers[q.id] || []).length > 0;

  function drawQuestion() {
    const q = questions[saved.index];
    const several = q.choose > 1;
    const choose = () => {
      saved.answers[q.id] = [...questionBox.querySelectorAll("input:checked")].map((input) => Number(input.value));
      save();
      limitChoices();
      drawMap();
    };
    // On "choose two" questions, lock the rest once two are ticked.
    const limitChoices = () => {
      const full = several && (saved.answers[q.id] || []).length >= q.choose;
      questionBox.querySelectorAll("input").forEach((input) => { input.disabled = full && !input.checked; });
    };
    questionBox.replaceChildren(h("fieldset", {},
      h("legend", { class: "stem" }, q.stem),
      several && h("p", { class: "muted" }, `Choose ${q.choose}. Untick one to change your answer.`),
      q.options.map((option, i) => h("label", { class: "option" },
        h("input", {
          type: several ? "checkbox" : "radio", name: "answer", value: i, onchange: choose,
          checked: (saved.answers[q.id] || []).includes(i),
        }), h("span", {}, option)))));
    limitChoices();
    position.textContent = `Question ${saved.index + 1} of ${questions.length}`;
    previous.disabled = saved.index === 0;
    next.disabled = saved.index === questions.length - 1;
    flag.textContent = saved.flags[q.id] ? "Remove flag" : "Flag for review";
  }

  function drawMap() {
    map.replaceChildren(...questions.map((q, i) => h("button", {
      class: `${answered(q) ? "answered" : ""} ${saved.flags[q.id] ? "flagged" : ""}`,
      "aria-current": i === saved.index ? "true" : null,
      "aria-label": `Question ${i + 1}, ${answered(q) ? "answered" : "not answered"}${saved.flags[q.id] ? ", flagged" : ""}`,
      onclick: () => goTo(i),
    }, String(i + 1))));
  }

  function goTo(index) {
    saved.index = index;
    save();
    drawQuestion();
    drawMap();
    scrollTo(0, 0);
    page.focus({ preventScroll: true });
  }

  function toggleFlag() {
    const q = questions[saved.index];
    saved.flags[q.id] = !saved.flags[q.id];
    save();
    drawQuestion();
    drawMap();
  }

  function askToFinish() {
    const missing = questions.filter((q) => !answered(q)).length;
    dialogText.textContent = missing
      ? `${plural(missing, "question")} not answered. Unanswered questions count as wrong.`
      : "You've answered every question.";
    dialog.showModal();
  }

  async function submit() {
    clearInterval(clock);
    finish.disabled = true;
    error.textContent = "";
    try {
      const result = await api(`/attempts/${id}/submit`, { body: { answers: saved.answers } });
      localStorage.removeItem(storageKey);
      if (isCurrent()) resultScreen(result);
    } catch (problem) {
      if (problem.status === 409) return render(); // already submitted in another tab
      if (!isCurrent()) return;
      error.textContent = `${problem.message} Your answers are saved in this browser.`;
      finish.disabled = false;
    }
  }

  function tick() {
    const seconds = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
    const minutes = Math.floor(seconds / 60);
    timer.textContent = `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
    timer.classList.toggle("low", seconds < 300);
    if (seconds === 0) {
      if (dialog.open) dialog.close();
      submit();
    }
  }

  show(attempt.certification,
    h("div", { class: "exam-bar" }, position, timer),
    questionBox,
    h("div", { class: "actions" }, previous, next, flag),
    h("h2", {}, "All questions"), map,
    error,
    h("div", { class: "actions" }, finish),
    dialog);
  drawQuestion();
  drawMap();
  const clock = setInterval(tick, 1000);
  leaveScreen = () => clearInterval(clock);
  tick();
}

// ---- Screen: results ----

function scoreBar(domain) {
  const fill = h("div");
  fill.style.width = percent(domain.correct, domain.total);
  return h("div", { class: "bar" }, fill);
}

// The score with a line where the pass mark is.
function passBar(correct, total, passPercent) {
  const fill = h("div");
  fill.style.width = percent(correct, total);
  const line = h("span", { class: "line" });
  const caption = h("span", { class: "caption" }, `Pass mark ${passPercent}%`);
  line.style.left = `${passPercent}%`;
  caption.style.left = `clamp(3.6rem, ${passPercent}%, calc(100% - 3.6rem))`; // keeps the words inside the box
  return h("div", { class: "mark" }, h("div", { class: passed(correct, total, passPercent) ? "bar" : "bar missed" }, fill), line, caption);
}

function tickIcon() {
  const make = (tag, attributes) => {
    const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
    Object.entries(attributes).forEach(([name, value]) => element.setAttribute(name, value));
    return element;
  };
  const svg = make("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
  svg.append(make("path", { d: "M4 13l5 5L20 6", pathLength: 1 })); // pathLength 1 lets CSS draw it
  return svg;
}

// Counts up to the score. The final number is set first and last, so it's right even if the animation can't run.
function countUp(element, target) {
  element.textContent = `${target}%`;
  if (document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const start = performance.now();
  const step = (now) => {
    const done = Math.min(1, (now - start) / 900);
    element.textContent = `${Math.round(target * (1 - (1 - done) ** 3))}%`;
    if (done < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  setTimeout(() => { element.textContent = `${target}%`; }, 1000);
}

function resultScreen(attempt) {
  const { questions, domains, pass_percent: passPercent } = attempt;
  const correct = questions.filter((q) => q.is_correct).length;
  const pass = passed(correct, questions.length, passPercent);
  const needed = neededToPass(questions.length, passPercent);
  const score = h("p", { class: "score" });
  const reviews = questions.map((q, n) => h("article", { class: "review" },
    h("p", { class: "muted" }, `Question ${n + 1}, ${q.domain}: ${q.is_correct ? "correct" : q.selected.length ? "wrong" : "not answered"}`),
    h("p", { class: "stem" }, q.stem),
    h("ul", {}, q.options.map((option, i) => {
      const right = q.correct.includes(i);
      const picked = q.selected.includes(i);
      const label = right ? (picked ? "Your answer, correct" : "Correct answer") : picked ? "Your answer, wrong" : null;
      return h("li", { class: right ? "right" : picked ? "wrong" : null }, label && h("b", {}, label), option);
    })),
    h("p", {}, q.explanation)));
  const onlyMissed = (event) => reviews.forEach((review, i) => { review.hidden = event.target.checked && questions[i].is_correct; });

  show("Results",
    h("a", { class: "back", href: `#/test/${attempt.test_id}` }, "← Back to test"),
    h("h1", {}, attempt.certification),
    h("section", { class: "outcome", "data-theme": "dark", "aria-label": "Your result" },
      score,
      h("p", { class: "verdict" }, pass && tickIcon(), pass ? "Passed" : "Not passed yet"),
      passBar(correct, questions.length, passPercent),
      h("p", {}, `${correct} of ${questions.length} correct. `, pass
        ? `You needed ${needed}.`
        : `You need ${needed}, so ${plural(needed - correct, "more correct answer")} to pass.`)),
    h("h2", {}, "Score by exam domain, weakest first"),
    domains.map((d) => h("div", { class: "domain" },
      h("div", {}, h("span", {}, d.domain), h("span", {}, `${d.correct} of ${d.total}`)),
      scoreBar(d))),
    h("h2", {}, "Answers"),
    correct < questions.length && h("label", { class: "filter" }, h("input", { type: "checkbox", onchange: onlyMissed }), "Only show questions I missed"),
    reviews);
  countUp(score, parseInt(percent(correct, questions.length)));
  scrollTo(0, 0);
  page.focus({ preventScroll: true });
}
