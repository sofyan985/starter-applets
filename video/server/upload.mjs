// Copyright 2024 Google LLC
// Modified for GhostQA (2026): server-side Gemini calls, structured QA
// analysis and automation test generation.

// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at

//     https://www.apache.org/licenses/LICENSE-2.0

// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import {GoogleGenerativeAI, SchemaType} from '@google/generative-ai'
import {GoogleAIFileManager} from '@google/generative-ai/server'
import fs from 'node:fs/promises'

// Server-only key. VITE_GEMINI_API_KEY is accepted as a legacy fallback so the
// original applet's .env still works, but it is never sent to the browser.
const key = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY
export const hasKey = Boolean(key && key !== 'your_key_here')
export const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash'

// Models tried in order when one is overloaded (503) or rate limited (429).
export const FALLBACK_MODELS = (
  process.env.GEMINI_FALLBACK_MODELS || 'gemini-3-flash-preview,gemini-3.5-flash-lite,gemini-3.8-flash,gemini-flash-latest'
)
  .split(',')
  .map(m => m.trim())
  .filter(m => m && m !== MODEL)

const sleep = ms => new Promise(r => setTimeout(r, ms))

// Calls Gemini with retry + model fallback. Returns {result, model}.
// Speed settings: low thinking is ~10x faster for this task with similar findings.
const THINKING = process.env.GEMINI_THINKING_LEVEL || 'low' // 'low' | 'high' | 'off'
const MEDIA_RES = process.env.GEMINI_MEDIA_RESOLUTION || 'MEDIA_RESOLUTION_MEDIUM'
const HEDGE_MS = Number(process.env.GEMINI_HEDGE_MS) || 12000

const rest = ({thinking, ...o}) => o
const callModel = (options, parts, model, timeout) => {
  const generationConfig = {...(options.generationConfig || {})}
  const level = options.thinking || THINKING
  if (level !== 'off') generationConfig.thinkingConfig = {thinkingLevel: level}
  if (MEDIA_RES && parts.some(p => p.fileData)) generationConfig.mediaResolution = MEDIA_RES
  return genAI
    .getGenerativeModel({...rest(options), generationConfig, model}, {timeout})
    .generateContent(parts)
    .then(result => ({result, model}))
}

// Hedged requests: start the primary model; if it fails or is still running after
// HEDGE_MS, start the next fallback in parallel. First success wins.
const generate = (options, parts, timeout = 75000) =>
  new Promise((resolve, reject) => {
    const models = [MODEL, ...FALLBACK_MODELS]
    let next = 0
    let pending = 0
    let done = false
    let lastError
    let timer
    const launch = () => {
      if (done || next >= models.length) {
        if (!done && pending === 0) reject(lastError || new Error('All Gemini models failed.'))
        return
      }
      const model = models[next++]
      pending++
      clearTimeout(timer)
      timer = setTimeout(launch, HEDGE_MS)
      callModel(options, parts, model, timeout).then(
        r => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(r)
        },
        error => {
          pending--
          lastError = error
          console.warn(`Gemini ${model} failed (${error?.status ?? error?.message?.slice(0, 80)})`)
          if (error?.status === 401 || error?.status === 403) {
            done = true
            clearTimeout(timer)
            return reject(error)
          }
          if (!done) launch()
        }
      )
    }
    launch()
  })

const fileManager = new GoogleAIFileManager(key || 'missing')
const genAI = new GoogleGenerativeAI(key || 'missing')

export const uploadVideo = async file => {
  try {
    const uploadResult = await fileManager.uploadFile(file.path, {
      displayName: file.originalname,
      mimeType: file.mimetype
    })
    return uploadResult.file
  } finally {
    fs.unlink(file.path).catch(() => {})
  }
}

export const checkProgress = async fileId => fileManager.getFile(fileId)

// Original applet endpoint, kept for compatibility.
export const promptVideo = async (uploadResult, prompt, model) => {
  const req = [
    {text: prompt},
    {fileData: {mimeType: uploadResult.mimeType, fileUri: uploadResult.uri}}
  ]
  const result = await genAI
    .getGenerativeModel({model: model || MODEL})
    .generateContent(req)
  return {
    text: result.response.text(),
    candidates: result.response.candidates,
    feedback: result.response.promptFeedback
  }
}

// ---------- GhostQA: structured bug analysis ----------

const S = SchemaType
const str = description => ({type: S.STRING, description})

const findingSchema = {
  type: S.OBJECT,
  properties: {
    title: str('Short, specific bug title'),
    finding_type: {
      type: S.STRING,
      enum: ['observed', 'suspected', 'recommendation'],
      description:
        'observed = clearly visible defect; suspected = visual evidence suggests a problem but it cannot be confirmed; recommendation = usability improvement'
    },
    category: {
      type: S.STRING,
      enum: [
        'UI/Visual',
        'Layout',
        'Navigation',
        'Form Validation',
        'Unresponsive Control',
        'Error Message',
        'Transition',
        'Usability',
        'Performance (visible)',
        'Accessibility',
        'Content'
      ]
    },
    severity: {type: S.STRING, enum: ['Critical', 'High', 'Medium', 'Low']},
    confidence: {
      type: S.NUMBER,
      description: 'Confidence 0.0 to 1.0 that this is a real defect'
    },
    timestamp_seconds: {
      type: S.NUMBER,
      description:
        'Second in the video where the issue is best visible. Use -1 if it cannot be determined.'
    },
    timestamp_precision: {
      type: S.STRING,
      enum: ['exact', 'approximate', 'unavailable']
    },
    page_or_screen: str('Page, screen or URL visible in the recording, if any'),
    description: str('What the problem is'),
    expected_behavior: str('What a correct application would do'),
    observed_behavior: str('What actually happens in the recording'),
    evidence: str(
      'The specific visual evidence in the video frames that supports this finding'
    ),
    reproduction_steps: {type: S.ARRAY, items: {type: S.STRING}},
    suggested_fix: str('Concrete suggestion for developers'),
    box_2d: {
      type: S.ARRAY,
      items: {type: S.INTEGER},
      description:
        'Bounding box of the defective UI element in the frame at timestamp_seconds, as [ymin, xmin, ymax, xmax] normalized to 0-1000. Omit if the defect is not a single visible element.'
    }
  },
  required: [
    'title',
    'finding_type',
    'category',
    'severity',
    'confidence',
    'timestamp_seconds',
    'timestamp_precision',
    'description',
    'expected_behavior',
    'observed_behavior',
    'evidence',
    'reproduction_steps',
    'suggested_fix'
  ]
}

const analysisSchema = {
  type: S.OBJECT,
  properties: {
    application_summary: str(
      'What application/website is shown and what the user does in the recording'
    ),
    analysis_summary: str('2-4 sentence QA summary of the overall findings'),
    video_duration_seconds: {type: S.NUMBER},
    findings: {type: S.ARRAY, items: findingSchema}
  },
  required: ['application_summary', 'analysis_summary', 'findings']
}

const analysisInstruction = `You are GhostQA, a meticulous senior software QA engineer.
You receive a screen recording of a website or application. Watch the whole video
frame by frame and report potential defects visible in it:
unexpected UI behavior, broken or missing visual elements, layout inconsistencies,
navigation failures, form validation problems, buttons that appear unresponsive,
error messages, unexpected page transitions and usability problems.

Rules:
- Only report what is supported by visual evidence in the video. Never claim hidden
  backend errors or functional failures you cannot see. If evidence is indirect,
  mark the finding as "suspected". Pure UX improvements are "recommendation".
- timestamp_seconds must be the moment the issue is visible. If you are not sure of
  the exact second, give your best estimate and mark precision "approximate". If you
  cannot place it, use -1 and "unavailable". Never invent precision.
- Confidence must reflect real uncertainty.
- Reproduction steps must be concrete actions a tester could follow, based on what the
  user does in the recording.
- If the recording shows no problems, return an empty findings array. Do not pad.
- When the defect is a specific visible element (a button, field, message, image, badge),
  give box_2d around it in the frame at timestamp_seconds, normalized 0-1000.
- Order findings by timestamp.`

const analysisCache = new Map()

export const analyzeVideo = async file => {
  if (analysisCache.has(file.uri)) return analysisCache.get(file.uri)
  const {result, model} = await generate({
    systemInstruction: analysisInstruction,
    thinking: process.env.GEMINI_ANALYSIS_THINKING || 'medium',
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: analysisSchema
    }
  }, [
    {fileData: {mimeType: file.mimeType, fileUri: file.uri}},
    {text: 'Analyze this screen recording and return the QA findings.'}
  ])
  const data = normalize(parseJson(result.response.text()))
  data.model = model
  data.analyzed_at = new Date().toISOString()
  analysisCache.set(file.uri, data)
  return data
}

const parseJson = text => {
  try {
    return JSON.parse(text)
  } catch {
    const m = text.match(/\{[\s\S]*\}/)
    if (m) return JSON.parse(m[0])
    throw new Error('Gemini returned a response that is not valid JSON.')
  }
}

const SEVERITIES = ['Critical', 'High', 'Medium', 'Low']
const validBox = b => {
  if (!Array.isArray(b) || b.length !== 4) return null
  const [y0, x0, y1, x1] = b.map(Number)
  if ([y0, x0, y1, x1].some(n => !Number.isFinite(n) || n < 0 || n > 1000)) return null
  if (y1 <= y0 || x1 <= x0) return null
  return [y0, x0, y1, x1]
}
const clamp01 = n => Math.max(0, Math.min(1, Number(n) || 0))

const normalize = data => {
  const findings = Array.isArray(data.findings) ? data.findings : []
  return {
    application_summary: data.application_summary || '',
    analysis_summary: data.analysis_summary || '',
    video_duration_seconds: Number(data.video_duration_seconds) || null,
    findings: findings
      .map((f, i) => {
        const t = Number(f.timestamp_seconds)
        const hasTime = Number.isFinite(t) && t >= 0
        return {
          id: `GQA-${String(i + 1).padStart(3, '0')}`,
          title: f.title || 'Untitled issue',
          finding_type: ['observed', 'suspected', 'recommendation'].includes(
            f.finding_type
          )
            ? f.finding_type
            : 'suspected',
          category: f.category || 'Usability',
          severity: SEVERITIES.includes(f.severity) ? f.severity : 'Low',
          confidence: clamp01(f.confidence > 1 ? f.confidence / 100 : f.confidence),
          timestamp_seconds: hasTime ? t : null,
          timestamp_precision: hasTime
            ? f.timestamp_precision === 'exact'
              ? 'exact'
              : 'approximate'
            : 'unavailable',
          page_or_screen: f.page_or_screen || '',
          description: f.description || '',
          expected_behavior: f.expected_behavior || '',
          observed_behavior: f.observed_behavior || '',
          evidence: f.evidence || '',
          reproduction_steps: Array.isArray(f.reproduction_steps)
            ? f.reproduction_steps.map(String)
            : [],
          suggested_fix: f.suggested_fix || '',
          box_2d: validBox(f.box_2d)
        }
      })
      .sort(
        (a, b) => (a.timestamp_seconds ?? 1e9) - (b.timestamp_seconds ?? 1e9)
      )
  }
}

// ---------- GhostQA: automation test generation ----------

const testSchema = {
  type: S.OBJECT,
  properties: {
    filename: str('Suggested filename ending in .js'),
    assumptions: {
      type: S.ARRAY,
      items: {type: S.STRING},
      description:
        'Every assumption made (URLs, selectors, test data) that could not be inferred from the recording'
    },
    code: str('The complete, runnable test file')
  },
  required: ['filename', 'assumptions', 'code']
}

// ---------- GhostQA: ask the recording ----------

const askSchema = {
  type: S.OBJECT,
  properties: {
    answer: str('Concise answer grounded in what is visible in the video'),
    references: {
      type: S.ARRAY,
      items: {
        type: S.OBJECT,
        properties: {
          timestamp_seconds: {type: S.NUMBER},
          label: str('What happens at this moment, 3-8 words')
        },
        required: ['timestamp_seconds', 'label']
      }
    }
  },
  required: ['answer', 'references']
}

export const askVideo = async ({file, question, context}) => {
  const {result, model} = await generate(
    {
      systemInstruction: `You are GhostQA, a QA engineer answering questions about a screen recording.
Answer only from what is visible or audible in the video; if the video does not show it, say so.
Cite the moments that support your answer as references with timestamp_seconds. Keep the answer under 120 words.`,
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
        responseSchema: askSchema
      }
    },
    [
      {fileData: {mimeType: file.mimeType, fileUri: file.uri}},
      {text: `Known findings (for context): ${context || 'none'}\n\nQuestion: ${question}`}
    ],
    90000
  )
  const data = parseJson(result.response.text())
  return {
    model,
    answer: data.answer || '',
    references: (Array.isArray(data.references) ? data.references : [])
      .filter(r => Number.isFinite(Number(r.timestamp_seconds)) && r.timestamp_seconds >= 0)
      .map(r => ({timestamp_seconds: Number(r.timestamp_seconds), label: String(r.label || '')}))
  }
}

export const generateTest = async ({bug, framework, file, context}) => {
  const fw = framework === 'cypress' ? 'Cypress' : 'Playwright (@playwright/test)'
  const options = {
    systemInstruction: `You are a senior SDET. Write a single ${fw} test file in JavaScript
that reproduces the given bug and asserts the EXPECTED (correct) behavior, so the test fails
while the bug exists and passes once fixed.
Include: a describe/test description, a header comment with setup assumptions, navigation to
the relevant page, the user interaction steps, expected assertions, and comments explaining
each step. Prefer resilient selectors (role, label, text, data-testid). Where a URL or selector
cannot be inferred from the recording, use a clearly named placeholder (e.g. BASE_URL env var,
'[data-testid="TODO-submit"]') and list it in assumptions. Do not claim the test has been run.

Stability rules (avoid flaky tests):
- Never use fixed sleeps (page.waitForTimeout / cy.wait(ms)). Rely on auto-waiting locators and
  web-first assertions (Playwright: await expect(locator).toBeVisible()/toHaveText(); Cypress:
  .should(...)).
- When the bug involves a request (submit, save, payment), wait for that specific response
  (page.waitForResponse / cy.intercept + cy.wait('@alias')) instead of a timeout.
- Read the base URL from process.env.BASE_URL (Playwright) or Cypress.config('baseUrl').
- Playwright: use test.describe + test.step for each reproduction step and take a screenshot
  at the point where the bug should be visible (path 'artifacts/<bug-id>.png').
- Keep one focused test per bug, no unrelated checks.`,
    generationConfig: {
      temperature: 0.3,
      responseMimeType: 'application/json',
      responseSchema: testSchema
    }
  }
  // The bug report already carries the visual evidence (labels, text, steps)
  // from the video analysis, so the video is only re-sent when requested.
  const parts = []
  if (file?.uri && process.env.TESTGEN_WITH_VIDEO === 'true') {
    parts.push({fileData: {mimeType: file.mimeType, fileUri: file.uri}})
  }
  parts.push({
    text: `Application context: ${context || 'unknown'}\n\nBug report:\n${JSON.stringify(
      bug,
      null,
      2
    )}\n\nUse the recording (if attached) to infer visible labels, button text and page structure.`
  })
  const {result, model} = await generate(options, parts, 90000)
  const data = parseJson(result.response.text())
  return {
    framework: framework === 'cypress' ? 'cypress' : 'playwright',
    model,
    filename: data.filename || `${bug.id || 'bug'}.spec.js`,
    assumptions: Array.isArray(data.assumptions) ? data.assumptions : [],
    code: data.code || ''
  }
}

export const describeError = error => {
  const msg = error?.message || String(error)
  const status = error?.status
  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(msg))
    return {status: 429, error: 'Gemini rate limit or quota reached. Wait a moment and retry.'}
  if (status === 401 || status === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(msg))
    return {status: 401, error: 'Gemini rejected the API key. Check GEMINI_API_KEY on the server.'}
  if (status === 503)
    return {status: 503, error: 'Gemini is under high demand right now. Please retry in a few seconds.'}
  if (status === 404)
    return {status: 400, error: `Model "${MODEL}" is not available for this key. Set GEMINI_MODEL.`}
  return {status: 500, error: msg.replace(/^\[GoogleGenerativeAI Error\]:\s*/, '')}
}
