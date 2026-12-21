const form = document.querySelector("form");
const table = document.querySelector("table");
const rows = table.tBodies[0];
const message = document.querySelector('[role="status"]');
let pending;

// A previous space must disappear immediately, even if its response arrives late.
function clearView() {
  pending?.abort();
  rows.replaceChildren();
  table.hidden = true;
  message.textContent = "";
}

form.addEventListener("input", clearView);
window.addEventListener("pagehide", clearView);
form.addEventListener("submit", async event => {
  event.preventDefault();
  clearView();
  pending = new AbortController();
  const { signal } = pending;
  const space = document.querySelector("#space").value;
  const token = document.querySelector("#token");
  const authorization = "Bearer " + token.value.trim();
  token.value = "";
  message.textContent = "Loading links…";
  try {
    const response = await fetch(`/spaces/${encodeURIComponent(space)}/links`, {
      headers: { authorization }, signal, cache: "no-store",
    });
    if (!response.ok) throw new Error();
    const { links } = await response.json();
    if (signal.aborted) return;
    for (const link of links) {
      const row = rows.insertRow();
      for (const field of ["from", "kind", "to", "level", "since"]) {
        row.insertCell().textContent = link[field];
      }
    }
    table.hidden = !links.length;
    message.textContent = `${links.length} ${links.length === 1 ? "link" : "links"} in ${space}`;
  } catch {
    if (!signal.aborted) message.textContent = "Cannot load links. Check the space ID and admin token.";
  }
});
