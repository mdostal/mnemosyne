import { test, expect } from "playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSpaces } from "../../src/spaces.mjs";
import { createMnemosyneServer } from "../../src/server.mjs";

test.use({ headless: true, launchOptions: { args: ["--disable-gpu"] } });

test("operator sees only the selected space and a space key cannot open it", async ({ page, request }) => {
  const root = mkdtempSync(path.join(tmpdir(), "links-ui-"));
  const spaces = createSpaces({ root });
  const server = createMnemosyneServer({ spaces, apiToken: "api", adminToken: "admin", pantheonClient: null });
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    async function seed(name) {
      const { id } = spaces.create({ name });
      const { key } = spaces.addKey(id, { write_levels: ["staff"], read_levels: ["staff"] });
      const response = await request.post(base + "/spaces/" + id + "/links", {
        headers: { authorization: "Bearer " + key },
        data: { from: "person:" + name, to: "conversation:" + name, level: "staff",
          kind: "called", since: "2026-12-20" },
      });
      expect(response.status()).toBe(201);
      return { id, key };
    }
    const a = await seed("Alice");
    const b = await seed("Bob");
    await page.goto(base + "/ui/links.html");
    for (const [space, name] of [[a, "Alice"], [b, "Bob"]]) {
      await page.getByLabel("Space ID").fill(space.id);
      await expect(page.locator("tbody tr")).toHaveCount(0);
      await page.getByLabel("Admin token").fill("admin");
      await page.getByRole("button").click();
      await expect(page.locator("td")).toHaveText([
        "person:" + name, "called", "conversation:" + name, "staff", "2026-12-20",
      ]);
    }
    await page.getByLabel("Admin token").fill(b.key);
    await page.getByRole("button").click();
    await expect(page.getByRole("status")).toContainText("Cannot load");
    await expect(page.locator("td")).toHaveCount(0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
