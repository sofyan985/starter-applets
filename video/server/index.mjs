// Copyright 2024 Google LLC
// Modified for GhostQA (2026).

// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at

//     https://www.apache.org/licenses/LICENSE-2.0

// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import express from 'express'
import ViteExpress from 'vite-express'
import multer from 'multer'
import os from 'node:os'
import {
  MODEL,
  analyzeVideo,
  checkProgress,
  describeError,
  generateTest,
  hasKey,
  promptVideo,
  uploadVideo
} from './upload.mjs'

const MAX_MB = Number(process.env.MAX_UPLOAD_MB) || 200
const ALLOWED = [
  'video/mp4',
  'video/mpeg',
  'video/quicktime',
  'video/webm',
  'video/x-msvideo',
  'video/x-flv',
  'video/3gpp',
  'video/x-ms-wmv',
  'video/mov'
]

const app = express()
app.use(express.json({limit: '2mb'}))

const requireKey = (req, res, next) => {
  if (!hasKey)
    return res.status(503).json({
      error: 'GEMINI_API_KEY is not configured on the server.'
    })
  next()
}

const sendError = (res, error) => {
  console.error(error)
  const {status, error: message} = describeError(error)
  res.status(status).json({error: message})
}

app.get('/api/health', (req, res) =>
  res.json({ok: true, keyConfigured: hasKey, model: MODEL, maxUploadMb: MAX_MB, version: (process.env.RENDER_GIT_COMMIT || 'local').slice(0, 7)})
)

const upload = multer({
  dest: os.tmpdir(),
  limits: {fileSize: MAX_MB * 1024 * 1024},
  fileFilter: (req, file, cb) =>
    ALLOWED.includes(file.mimetype)
      ? cb(null, true)
      : cb(new Error(`Unsupported file type "${file.mimetype}". Upload MP4, MOV or WebM.`))
})

app.post('/api/upload', requireKey, (req, res) => {
  upload.single('video')(req, res, async err => {
    if (err) {
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? `File is larger than ${MAX_MB} MB.`
          : err.message
      return res.status(400).json({error: message})
    }
    if (!req.file) return res.status(400).json({error: 'No video file received.'})
    try {
      res.json({data: await uploadVideo(req.file)})
    } catch (error) {
      sendError(res, error)
    }
  })
})

app.post('/api/progress', requireKey, async (req, res) => {
  try {
    res.json({progress: await checkProgress(req.body.fileId)})
  } catch (error) {
    sendError(res, error)
  }
})

app.post('/api/analyze', requireKey, async (req, res) => {
  try {
    const {file} = req.body
    if (!file?.uri) return res.status(400).json({error: 'Missing uploaded file.'})
    res.json(await analyzeVideo(file))
  } catch (error) {
    sendError(res, error)
  }
})

app.post('/api/generate-test', requireKey, async (req, res) => {
  try {
    if (!req.body.bug) return res.status(400).json({error: 'Missing bug.'})
    res.json(await generateTest(req.body))
  } catch (error) {
    sendError(res, error)
  }
})

// Original applet endpoint (kept).
app.post('/api/prompt', requireKey, async (req, res) => {
  try {
    const {uploadResult, prompt, model} = req.body
    res.json(await promptVideo(uploadResult, prompt, model))
  } catch (error) {
    sendError(res, error)
  }
})

const port =
  Number(process.env.PORT) ||
  (process.env.NODE_ENV === 'production' ? 8080 : 8000)

ViteExpress.config({mode: process.env.NODE_ENV === 'production' ? 'production' : 'development'})
ViteExpress.listen(app, port, () =>
  console.log(`GhostQA listening on :${port} (model ${MODEL}, key ${hasKey ? 'set' : 'MISSING'})`)
)
