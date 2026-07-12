import { test, expect } from "@playwright/test"
import AxeBuilder from "@axe-core/playwright"

// Smoke + accessibility. Unauthenticated users are redirected to /login; we
// assert the login screen renders and has no critical axe violations.
test("login screen renders and is accessible", async ({ page }) => {
  await page.goto("/overview")
  await expect(page).toHaveURL(/\/login/)
  await expect(page.getByRole("heading", { name: "StreamKeeper" })).toBeVisible()

  const results = await new AxeBuilder({ page }).analyze()
  const critical = results.violations.filter((v) => v.impact === "critical")
  expect(critical).toEqual([])
})
