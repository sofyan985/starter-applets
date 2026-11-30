// GhostQA — built on Google's Gemini video starter applet (Apache-2.0).
import {useEffect, useMemo, useRef, useState} from 'react'
import c from 'classnames'
import {
  bugToMarkdown,
  copyText,
  download,
  formatTime,
  riskScore,
  SEVERITIES
} from './utils'

const STAGES = [
  {key: 'uploading', label: 'Uploading recording'},
  {key: 'processing', label: 'Gemini File API processing'},
  {key: 'analyzing', label: 'Gemini analyzing frames & timeline'},
  {key: 'done', label: 'Findings ready'}
]
const MAX_MB = 200
const jsName = n => {
  const base = (n || 'ghostqa-test.js').split('/').pop()
  return base.endsWith('.js') ? base : base + '.js'
}

const api = async (path, body) => {
  let resp
  try {
    resp = await fetch(path, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body)
    })
  } catch {
    throw new Error('Network error: could not reach the GhostQA server.')
  }
  const data = await resp.json().catch(() => ({}))
  if (!resp.ok || data.error)
    throw new Error(
      typeof data.error === 'string' ? data.error : `Request failed (${resp.status})`
    )
  return data
}

const uploadWithProgress = (file, onProgress) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const form = new FormData()
    form.set('video', file)
    xhr.open('POST', '/api/upload')
    xhr.upload.onprogress = e =>
      e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100))
    xhr.onload = () => {
      let data = {}
      try {
        data = JSON.parse(xhr.responseText)
      } catch {}
      if (xhr.status >= 400 || data.error)
        reject(new Error(data.error || `Upload failed (${xhr.status})`))
      else resolve(data.data)
    }
    xhr.onerror = () => reject(new Error('Upload failed: network error.'))
    xhr.send(form)
  })

export default function App() {
  const [health, setHealth] = useState(null)
  const [localFile, setLocalFile] = useState(null)
  const [vidUrl, setVidUrl] = useState(null)
  const [geminiFile, setGeminiFile] = useState(null)
  const [stage, setStage] = useState(null)
  const [uploadPct, setUploadPct] = useState(0)
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)
  const [selectedId, setSelectedId] = useState(null)
  const [filter, setFilter] = useState('All')
  const [duration, setDuration] = useState(0)
  const [currentTime, setCurrentTime] = useState(0)
  const [tests, setTests] = useState({})
  const [framework, setFramework] = useState('playwright')
  const [dragOver, setDragOver] = useState(false)
  const [toast, setToast] = useState(null)
  const videoRef = useRef()
  const inputRef = useRef()

  useEffect(() => {
    fetch('/api/health')
      .then(r => r.json())
      .then(setHealth)
      .catch(() => setHealth({ok: false}))
  }, [])

  const notify = msg => {
    setToast(msg)
    setTimeout(() => setToast(null), 1800)
  }

  const findings = result?.findings || []
  const selected = findings.find(f => f.id === selectedId)
  const visible =
    filter === 'All' ? findings : findings.filter(f => f.severity === filter)
  const counts = useMemo(() => {
    const out = {Critical: 0, High: 0, Medium: 0, Low: 0}
    findings.forEach(f => out[f.severity]++)
    return out
  }, [findings])
  const categories = useMemo(() => {
    const out = {}
    findings.forEach(f => (out[f.category] = (out[f.category] || 0) + 1))
    return Object.entries(out).sort((a, b) => b[1] - a[1])
  }, [findings])
  const score = riskScore(findings)

  const pickFile = file => {
    setError(null)
    if (!file) return
    if (!file.type.startsWith('video/')) {
      setError(`"${file.name}" is not a video. Upload MP4, MOV or WebM.`)
      return
    }
    if (file.size > MAX_MB * 1024 * 1024) {
      setError(`File is ${(file.size / 1048576).toFixed(0)} MB; limit is ${MAX_MB} MB.`)
      return
    }
    setLocalFile(file)
    setVidUrl(URL.createObjectURL(file))
    setGeminiFile(null)
    setResult(null)
    setTests({})
    setSelectedId(null)
    setStage(null)
  }

  const loadSample = async () => {
    try {
      const blob = await (await fetch('/sample-checkout.mp4')).blob()
      pickFile(new File([blob], 'sample-checkout.mp4', {type: 'video/mp4'}))
    } catch {
      setError('Could not load the sample video.')
    }
  }

  const waitActive = async name => {
    for (let i = 0; i < 180; i++) {
      const {progress} = await api('/api/progress', {fileId: name})
      if (progress.state === 'ACTIVE') return progress
      if (progress.state === 'FAILED')
        throw new Error('Gemini could not process this video file.')
      await new Promise(r => setTimeout(r, 2000))
    }
    throw new Error('Timed out waiting for Gemini to process the video.')
  }

  const analyze = async () => {
    setError(null)
    try {
      let file = geminiFile
      if (!file) {
        setStage('uploading')
        setUploadPct(0)
        const uploaded = await uploadWithProgress(localFile, setUploadPct)
        setStage('processing')
        file = await waitActive(uploaded.name)
        setGeminiFile(file)
      }
      setStage('analyzing')
      const data = await api('/api/analyze', {
        file: {uri: file.uri, mimeType: file.mimeType}
      })
      setResult(data)
      setSelectedId(data.findings[0]?.id || null)
      setStage('done')
    } catch (e) {
      setError(e.message)
      setStage(null)
    }
  }

  const seek = f => {
    setSelectedId(f.id)
    if (f.timestamp_seconds != null && videoRef.current) {
      videoRef.current.currentTime = f.timestamp_seconds
      videoRef.current.pause()
    }
  }

  const genTest = async bug => {
    const key = bug.id + framework
    setTests(t => ({...t, [key]: {loading: true}}))
    try {
      const data = await api('/api/generate-test', {
        bug,
        framework,
        file: geminiFile ? {uri: geminiFile.uri, mimeType: geminiFile.mimeType} : null,
        context: result?.application_summary
      })
      setTests(t => ({...t, [key]: data}))
    } catch (e) {
      setTests(t => ({...t, [key]: {error: e.message}}))
    }
  }

  const exportJson = () =>
    download(
      'ghostqa-findings.json',
      JSON.stringify({source: localFile?.name, ...result}, null, 2),
      'application/json'
    )
  const exportAllMd = () =>
    download(
      'ghostqa-report.md',
      `# GhostQA Report — ${localFile?.name || ''}\n\n${result.analysis_summary}\n\n` +
        `AI-estimated risk indicator: ${score}/100 (not a certified quality metric)\n\n` +
        findings.map(bugToMarkdown).join('\n\n---\n\n'),
      'text/markdown'
    )

  const busy = stage && stage !== 'done'
  const nowId = findings.find(
    f => f.timestamp_seconds != null && Math.abs(currentTime - f.timestamp_seconds) < 1.5
  )?.id
  const test = selected && tests[selected.id + framework]

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <div className="logo">👻</div>
          <div>
            <h1>GhostQA</h1>
            <p>From Screen Recording to Automated Testing.</p>
          </div>
        </div>
        <div className="headerRight">
          <span className="pill gemini">
            <span className="spark">✦</span> Powered by Gemini
            {health?.model ? ` · ${health.model}` : ''}
          </span>
          {health && !health.keyConfigured && (
            <span className="pill danger">Server API key missing</span>
          )}
        </div>
      </header>

      {!vidUrl && (
        <section className="hero">
          <div className="aurora" aria-hidden="true"><span /><span /><span /></div>
          <div className="gridBg" aria-hidden="true" />
          <div className="ghostOrb" aria-hidden="true">👻</div>
          <span className="eyebrow"><span className="spark">✦</span> Built on Gemini multimodal video understanding</span>
          <h2 className="heroTitle">
            Find the bugs hiding in your
            <br />
            <span className="gradText">screen recordings.</span>
          </h2>
          <p className="heroSub">
            Drop in a recording of any web or mobile app. Gemini watches it like a senior
            QA engineer and returns timestamped bugs, ready-to-file reports and
            Playwright or Cypress tests.
          </p>
          <div className="heroCtas">
            <button className="btn primary big" onClick={() => inputRef.current.click()}>
              ⬆ Upload a recording
            </button>
            <button className="btn ghost big" onClick={loadSample}>
              ▶ Try the sample checkout video
            </button>
          </div>
          <div className="capRow">
            <span>🎥 Video understanding</span>
            <span>⏱ Temporal reasoning</span>
            <span>🧩 Structured JSON</span>
            <span>⚡ Test code generation</span>
          </div>
          <ol className="howItWorks" aria-label="How GhostQA works">
            <li><span className="stepNum">1</span><div><b>Upload</b><span>Screen recording of any web or mobile app</span></div></li>
            <li><span className="stepNum">2</span><div><b>Gemini watches</b><span>Visual and temporal reasoning over every frame</span></div></li>
            <li><span className="stepNum">3</span><div><b>Timestamped bugs</b><span>Severity, evidence, repro steps, suggested fix</span></div></li>
            <li><span className="stepNum">4</span><div><b>Automation tests</b><span>Playwright or Cypress in one click</span></div></li>
          </ol>
        </section>
      )}

      {!vidUrl || !result ? (
        <section
          className={c('dropzone', {dragOver, compact: vidUrl})}
          onDragOver={e => {
            e.preventDefault()
            setDragOver(true)
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={e => {
            e.preventDefault()
            setDragOver(false)
            if (!busy) pickFile(e.dataTransfer.files[0])
          }}
        >
          {vidUrl ? (
            <div className="preUpload">
              <video src={vidUrl} controls className="previewVideo" />
              <div className="preUploadSide">
                <h3>{localFile.name}</h3>
                <p className="muted">
                  {(localFile.size / 1048576).toFixed(1)} MB · {localFile.type}
                </p>
                {busy ? (
                  <ol className="stages" aria-live="polite">
                    {STAGES.map((s, i) => {
                      const idx = STAGES.findIndex(x => x.key === stage)
                      return (
                        <li
                          key={s.key}
                          className={c({done: i < idx, active: i === idx})}
                        >
                          <span className="dot" />
                          {s.label}
                          {s.key === 'uploading' && i === idx && ` · ${uploadPct}%`}
                        </li>
                      )
                    })}
                  </ol>
                ) : (
                  <div className="row">
                    <button className="btn primary" onClick={analyze}>
                      ✦ Analyze Video
                    </button>
                    <button className="btn" onClick={() => inputRef.current.click()}>
                      Choose another
                    </button>
                  </div>
                )}
                {busy && <Elapsed />}
                {busy && (
                  <p className="muted small">
                    Gemini is watching the full recording. This usually takes 20–90 seconds.
                  </p>
                )}
              </div>
            </div>
          ) : (
            <div className="dropInner">
              <div className="dropIcon">⬆</div>
              <h3>Or drag & drop a screen recording here</h3>
              <p className="muted">MP4, MOV or WebM · up to {MAX_MB} MB</p>
              <button className="btn primary" onClick={() => inputRef.current.click()}>
                Browse files
              </button>
            </div>
          )}
        </section>
      ) : null}

      {error && (
        <div className="errorBox" role="alert">
          <strong>Something went wrong.</strong> {error}
          {localFile && (
            <button className="btn small" onClick={analyze}>
              Retry
            </button>
          )}
        </div>
      )}

      {result && (
        <>
          <section className="stats">
            <div className="stat score">
              <div className="label">Risk indicator</div>
              <div className="value">{score}<span>/100</span></div>
              <div className="hint">AI-estimated, not a certified quality metric</div>
            </div>
            <div className="stat">
              <div className="label">Potential issues</div>
              <div className="value">{findings.length}</div>
            </div>
            {SEVERITIES.map(s => (
              <div key={s} className={c('stat', 'sev-' + s)}>
                <div className="label">{s}</div>
                <div className="value">{counts[s]}</div>
              </div>
            ))}
          </section>

          <section className="summary card">
            <div>
              <div className="label">Analysis summary</div>
              <p>{result.analysis_summary}</p>
              <p className="muted small">{result.application_summary}</p>
            </div>
            <div className="cats">
              {categories.map(([k, v]) => (
                <span key={k} className="chip">
                  {k} <b>{v}</b>
                </span>
              ))}
            </div>
            <div className="row">
              <button className="btn" onClick={exportJson}>Export JSON</button>
              <button className="btn" onClick={exportAllMd}>Download full report</button>
              <button className="btn" onClick={() => inputRef.current.click()}>
                New recording
              </button>
            </div>
          </section>

          <section className="workspace">
            <div className="left">
              <div className="card videoCard">
                <video
                  ref={videoRef}
                  src={vidUrl}
                  controls
                  onLoadedMetadata={e => setDuration(e.target.duration)}
                  onTimeUpdate={e => setCurrentTime(e.target.currentTime)}
                />
                <div className="timeline">
                  <div
                    className="playhead"
                    style={{left: `${(currentTime / (duration || 1)) * 100}%`}}
                  />
                  {findings
                    .filter(f => f.timestamp_seconds != null)
                    .map(f => (
                      <button
                        key={f.id}
                        title={`${formatTime(f.timestamp_seconds)} · ${f.title}`}
                        aria-label={`Jump to ${f.id} at ${formatTime(f.timestamp_seconds)}: ${f.title}`}
                        className={c('marker', 'sev-' + f.severity, {
                          active: f.id === selectedId
                        })}
                        style={{
                          left: `${Math.min(100, (f.timestamp_seconds / (duration || 1)) * 100)}%`
                        }}
                        onClick={() => seek(f)}
                      />
                    ))}
                </div>
              </div>

              <div className="filters">
                {['All', ...SEVERITIES].map(s => (
                  <button
                    key={s}
                    aria-pressed={filter === s}
                    className={c('chip', 'clickable', {active: filter === s})}
                    onClick={() => setFilter(s)}
                  >
                    {s}
                  </button>
                ))}
              </div>

              <div className="bugList">
                {visible.length === 0 && (
                  <div className="card muted">
                    {findings.length === 0
                      ? 'Gemini found no visible defects in this recording.'
                      : 'No findings at this severity.'}
                  </div>
                )}
                {visible.map(f => (
                  <button
                    key={f.id}
                    aria-current={f.id === selectedId ? 'true' : undefined}
                    className={c('bugCard', 'sev-' + f.severity, {
                      now: f.id === nowId,
                      active: f.id === selectedId
                    })}
                    onClick={() => seek(f)}
                  >
                    <div className="bugTop">
                      <span className={c('sev', 'sev-' + f.severity)}>{f.severity}</span>
                      {f.id === nowId && <span className="nowBadge">● on screen</span>}
                      <span className="time">
                        {f.timestamp_seconds != null
                          ? `${f.timestamp_precision === 'approximate' ? '~' : ''}${formatTime(f.timestamp_seconds)}`
                          : 'time n/a'}
                      </span>
                    </div>
                    <div className="bugTitle">{f.title}</div>
                    <div className="bugMeta">
                      {f.id} · {f.category} · {f.finding_type} ·{' '}
                      {Math.round(f.confidence * 100)}% conf.
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div className="right">
              {selected ? (
                <div className="card detail">
                  <div className="detailHead">
                    <div>
                      <div className="muted small">
                        {selected.id} · {selected.category} ·{' '}
                        <span className={'type-' + selected.finding_type}>
                          {selected.finding_type}
                        </span>
                      </div>
                      <h2>{selected.title}</h2>
                    </div>
                    <span className={c('sev', 'big', 'sev-' + selected.severity)}>
                      {selected.severity}
                    </span>
                  </div>
                  <div className="metaRow">
                    <span>
                      ⏱{' '}
                      {selected.timestamp_seconds != null
                        ? `${formatTime(selected.timestamp_seconds)} (${selected.timestamp_precision})`
                        : 'Timestamp unavailable'}
                    </span>
                    <span>Confidence {Math.round(selected.confidence * 100)}%</span>
                    {selected.page_or_screen && <span>📄 {selected.page_or_screen}</span>}
                  </div>
                  <p>{selected.description}</p>
                  <div className="grid2">
                    <div>
                      <div className="label">Expected</div>
                      <p>{selected.expected_behavior}</p>
                    </div>
                    <div>
                      <div className="label">Actual</div>
                      <p>{selected.observed_behavior}</p>
                    </div>
                  </div>
                  <div className="label">Video evidence</div>
                  <p>{selected.evidence}</p>
                  <div className="label">Steps to reproduce</div>
                  <ol className="steps">
                    {selected.reproduction_steps.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ol>
                  <div className="label">Suggested fix</div>
                  <p>{selected.suggested_fix}</p>
                  <div className="row">
                    <button
                      className="btn"
                      onClick={() => copyText(bugToMarkdown(selected)).then(() => notify('Bug report copied'))}
                    >
                      Copy report
                    </button>
                    <button
                      className="btn"
                      onClick={() =>
                        copyText(selected.reproduction_steps.map((s, i) => `${i + 1}. ${s}`).join('\n')).then(() =>
                          notify('Steps copied')
                        )
                      }
                    >
                      Copy steps
                    </button>
                    <button
                      className="btn"
                      onClick={() => download(`${selected.id}.md`, bugToMarkdown(selected), 'text/markdown')}
                    >
                      Download .md
                    </button>
                  </div>

                  <div className="automation">
                    <div className="autoHead">
                      <h3>⚡ Automation test</h3>
                      <div className="seg">
                        {['playwright', 'cypress'].map(fw => (
                          <button
                            key={fw}
                            aria-pressed={framework === fw}
                            className={c({active: framework === fw})}
                            onClick={() => setFramework(fw)}
                          >
                            {fw === 'playwright' ? 'Playwright' : 'Cypress'}
                          </button>
                        ))}
                      </div>
                    </div>
                    {!test || test.error ? (
                      <>
                        {test?.error && <div className="errorBox inline">{test.error}</div>}
                        <button className="btn primary" onClick={() => genTest(selected)}>
                          ✦ Generate Automation Test
                        </button>
                      </>
                    ) : test.loading ? (
                      <div className="muted">Gemini is writing the test<span className="dots" /></div>
                    ) : (
                      <>
                        {test.assumptions.length > 0 && (
                          <div className="assumptions">
                            <div className="label">Assumptions to review</div>
                            <ul>
                              {test.assumptions.map((a, i) => (
                                <li key={i}>{a}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        <div className="codeHead">
                          <span>{test.filename}</span>
                          <div className="row">
                            <button className="btn small" onClick={() => copyText(test.code).then(() => notify('Code copied'))}>
                              Copy
                            </button>
                            <button
                              className="btn small"
                              onClick={() => download(jsName(test.filename), test.code, 'text/javascript')}
                            >
                              Download .js
                            </button>
                            <button className="btn small" onClick={() => genTest(selected)}>
                              Regenerate
                            </button>
                          </div>
                        </div>
                        <pre className="code"><code>{test.code}</code></pre>
                        <p className="muted small">
                          Generated by Gemini from the recording. Not yet executed against your app.
                        </p>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <div className="card muted">Select a finding to see its report.</div>
              )}
            </div>
          </section>
        </>
      )}

      <input
        ref={inputRef}
        type="file"
        accept="video/*"
        hidden
        onChange={e => {
          pickFile(e.target.files[0])
          e.target.value = ''
        }}
      />
      <footer className="footer">
        GhostQA · Findings are AI-generated from visual evidence and should be verified by a tester.
      </footer>
      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}

function Elapsed() {
  const [secs, setSecs] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setSecs(s => s + 1), 1000)
    return () => clearInterval(t)
  }, [])
  return <p className="elapsed">{secs}s elapsed</p>
}
