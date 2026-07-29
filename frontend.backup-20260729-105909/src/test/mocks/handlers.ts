import { http, HttpResponse } from "msw"

// Mock the API at the network boundary. Paths mirror the live OpenAPI spec so
// the generated Orval client is exercised exactly as in production.
const base = "*/api/v1"

export const handlers = [
  http.get(`${base}/platforms`, () =>
    HttpResponse.json([{ code: "tiktok", display_name: "TikTok", is_enabled: true }]),
  ),
  http.get(`${base}/targets`, () =>
    HttpResponse.json([
      {
        id: "t1",
        platform: "tiktok",
        username: "charlidamelio",
        status: "active",
        quality_pref: "source",
        check_interval_seconds: 60,
        last_checked_at: new Date().toISOString(),
        last_live_at: new Date().toISOString(),
        is_live: true,
      },
    ]),
  ),
  http.post(`${base}/targets`, async ({ request }) => {
    const body = (await request.json()) as { platform: string; username: string }
    return HttpResponse.json(
      {
        id: "t2",
        platform: body.platform,
        username: body.username,
        status: "active",
        quality_pref: "source",
        check_interval_seconds: 60,
        is_live: false,
      },
      { status: 201 },
    )
  }),
  http.get(`${base}/recordings`, () => HttpResponse.json([])),
  http.get(`${base}/webhooks`, () => HttpResponse.json([])),
]
