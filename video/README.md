# 👻 GhostQA — From Screen Recording to Automated Testing

GhostQA is a Gemini-powered QA assistant. Upload a screen recording of a website or app and Gemini:

1. **Detects potential bugs**: visual glitches, layout breaks, unresponsive controls, navigation and form-validation problems, error messages, usability issues. Each finding is labelled *observed*, *suspected* or *recommendation*.
2. **Timestamps the evidence**: click a bug card or a timeline marker and the video jumps to that moment. Timestamps Gemini can't pin down are marked approximate or unavailable.
3. **Writes professional bug reports**: ID, severity, category, steps to reproduce, expected vs actual, evidence, suggested fix and confidence. Copy them, or download them as Markdown or JSON.
4. **Generates automation tests**: one click produces a Playwright or Cypress test for the bug, with every assumed URL or selector listed. Tests are generated, not executed.
5. **Shows a quality dashboard**: severity counts, a category breakdown, a summary and an AI-estimated risk indicator (not a certified metric).

Built on the [Gemini video starter applet](https://github.com/google-gemini/starter-applets/tree/main/video) (React + Vite + Express).

## Gemini capabilities used
- Multimodal **video understanding** through the Gemini File API
- **Temporal reasoning**: per-finding timestamps
- **Visual reasoning**: UI defects from frames
- **Structured output** (`responseSchema` + JSON mode), validated and normalized on the server
- **Context-aware code generation**: tests are written from the bug report *and* the recording

## Run locally
```bash
cd video
cp .env.example .env       # add your GEMINI_API_KEY
npm install
npm run dev                # http://localhost:8000
```
Production: `npm run build && npm start` (serves `dist/` on `$PORT`, default 8080).

## Environment variables
| Name | Required | Notes |
| --- | --- | --- |
| `GEMINI_API_KEY` | yes | Server-side only; never exposed to the browser |
| `GEMINI_MODEL` | no | Default `gemini-2.5-flash` |
| `MAX_UPLOAD_MB` | no | Default 200 |

## Deploy (Render, free plan)
Vercel's serverless functions cap request bodies at about 4.5 MB, which is too small for screen recordings, so GhostQA runs as one Express service.

1. On render.com, choose **New → Blueprint** and pick this repository (it uses `render.yaml` in the repo root).
2. When asked, paste `GEMINI_API_KEY`.
3. Deploy. The health check is `/api/health`.

The same service runs on Google Cloud Run (`gcloud run deploy --source video`) or Railway.

## API
- `GET /api/health` returns whether the key is configured and which model is used
- `POST /api/upload` (multipart `video`) uploads the video to the Gemini File API
- `POST /api/progress` `{fileId}` returns the file's processing state
- `POST /api/analyze` `{file:{uri,mimeType}}` returns structured findings (cached per file)
- `POST /api/generate-test` `{bug, framework: 'playwright'|'cypress', file, context}` returns a test script

## Limitations
- Findings come only from visual evidence. GhostQA cannot see backend errors, network calls or console logs.
- Generated tests use placeholder selectors and URLs where the recording can't reveal them. Review them before running.
- The analysis cache is in memory and resets on restart. Uploaded files expire from the Gemini File API after 48 hours.
