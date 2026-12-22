// Shows the contact address if the site's owner has set one.
fetch("/api/site").then((response) => response.json()).then(({ contact }) => {
  if (!contact) return;
  const line = document.getElementById("contact");
  const link = line.querySelector("a");
  link.href = "mailto:" + contact;
  link.textContent = contact;
  line.hidden = false;
}).catch(() => {});
