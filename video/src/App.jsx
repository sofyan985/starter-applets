// GhostQA — built on Google's Gemini video starter applet (Apache-2.0).
import {useEffect, useMemo, useRef, useState} from 'react'
import c from 'classnames'
import {
  bugToJira,
  bugToMarkdown,
  copyText,
  findingsToJiraCsv,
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
  const [logs, setLogs] = useState([])
  const preUpload = useRef(null)
  const [aspect, setAspect] = useState(16 / 9)
  const [askQ, setAskQ] = useState('')
  const [askLog, setAskLog] = useState([])
  const [jira, setJira] = useState({})
  const t0 = useRef(0)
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
    // Start uploading + Gemini processing immediately, before the user clicks Analyze.
    const pre = uploadWithProgress(file, setUploadPct).then(u => waitActive(u.name))
    pre.catch(() => {})
    preUpload.current = {file, pre}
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

  const log = (text, kind = '') =>
    setLogs(l => [...l, {t: ((Date.now() - t0.current) / 1000).toFixed(1), text, kind}])

  const analyze = async () => {
    setError(null)
    setLogs([])
    t0.current = Date.now()
    try {
      let file = geminiFile
      if (!file && preUpload.current?.file === localFile) {
        setStage('uploading')
        log('Upload started in background when the file was selected...')
        try {
          file = await preUpload.current.pre
          log('Video already uploaded and processed by Gemini', 'ok')
          setGeminiFile(file)
        } catch {
          log('Background upload failed, retrying...')
          preUpload.current = null
        }
      }
      if (!file) {
        setStage('uploading')
        setUploadPct(0)
        log(`Uploading ${localFile.name} (${(localFile.size / 1048576).toFixed(1)} MB)...`)
        const uploaded = await uploadWithProgress(localFile, setUploadPct)
        log('Upload complete', 'ok')
        setStage('processing')
        log('Gemini File API processing video...')
        file = await waitActive(uploaded.name)
        log('Video ready for analysis', 'ok')
        setGeminiFile(file)
      }
      setStage('analyzing')
      log(`Analyzing frames and timeline with ${health?.model || 'Gemini'}...`)
      const data = await api('/api/analyze', {
        file: {uri: file.uri, mimeType: file.mimeType}
      })
      log(`${data.findings.length} potential issue${data.findings.length === 1 ? '' : 's'} found`, 'ok')
      setResult(data)
      setSelectedId(data.findings[0]?.id || null)
      setStage('done')
    } catch (e) {
      log(e.message, 'err')
      setError(e.message)
      setStage(null)
    }
  }

  const ask = async q => {
    const question = (q ?? askQ).trim()
    if (!question || !geminiFile) return
    setAskQ('')
    const idx = askLog.length
    setAskLog(l => [...l, {q: question, loading: true}])
    try {
      const data = await api('/api/ask', {
        file: {uri: geminiFile.uri, mimeType: geminiFile.mimeType},
        question,
        context: findings.map(f => `${f.id} @${f.timestamp_seconds}s ${f.title}`).join('; ')
      })
      setAskLog(l => l.map((x, i) => (i === idx ? {q: question, ...data} : x)))
    } catch (e) {
      setAskLog(l => l.map((x, i) => (i === idx ? {q: question, error: e.message} : x)))
    }
  }

  const ticketSeq = useRef(100)
  const createJira = async bug => {
    if (!health?.jiraConfigured) {
      // No Jira site connected: create the ticket inside GhostQA (Jira format, ready to import).
      setJira(j => (j[bug.id]?.key ? j : {...j, [bug.id]: {key: `QA-${++ticketSeq.current}`, local: true, created: new Date()}}))
      return
    }
    setJira(j => ({...j, [bug.id]: {loading: true}}))
    try {
      const data = await api('/api/jira', {bug})
      setJira(j => ({...j, [bug.id]: data}))
    } catch (e) {
      setJira(j => ({...j, [bug.id]: {error: e.message}}))
    }
  }

  const seekTo = t => {
    if (videoRef.current) {
      videoRef.current.currentTime = t
      videoRef.current.pause()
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

  const sevClass = s => 'sev-' + s
  const tsLabel = f =>
    f.timestamp_seconds != null
      ? `${f.timestamp_precision === 'approximate' ? '~' : ''}${formatTime(f.timestamp_seconds)}`
      : '--:--'

  return (
    <div className="app">
      <nav className="nav">
        <div className="navBrand">
          <span className="mark" aria-hidden="true">👻</span>
          <span className="wordmark">GhostQA</span>
        </div>
        <div className="navRight">
          <span className="navMeta">
            <span className={c('dot', health?.keyConfigured ? 'ok' : 'warn')} />
            Gemini {health?.model ? `· ${health.model}` : ''}
          </span>
          {health && !health.keyConfigured && <span className="badge sev-Critical">API key missing</span>}
          <button className="btn solid" onClick={() => inputRef.current.click()}>
            Analyze a recording
          </button>
        </div>
      </nav>

      {!vidUrl && (
        <section className="hero">
          <div className="mesh" aria-hidden="true"><i /><i /><i /><i /></div>
          <div className="floorWrap" aria-hidden="true"><div className="floor" /></div>
          <div className="gridBg" aria-hidden="true" />
          <span className="pillTag"><span className="pulse" /> Gemini-powered QA · now in beta</span>
          <h1 className="heroTitle">
            From screen recording
            <br />
            <span className="shine">to automated tests</span>
          </h1>
          <p className="heroSub">
            Gemini watches your app's screen recordings like a senior QA engineer: it finds
            visual and behavioral bugs, pins each one to the exact second, and writes the
            report and the Playwright or Cypress test.
          </p>
          <div className="heroCtas">
            <button className="btn solid big" onClick={() => inputRef.current.click()}>
              Upload a recording <span aria-hidden="true">›</span>
            </button>
            <button className="btn outline big" onClick={loadSample}>
              Try the sample video
            </button>
            <a className="textLink" href="#how">How it works</a>
          </div>

          <div
            className="stage"
            onMouseMove={e => {
              const r = e.currentTarget.getBoundingClientRect()
              e.currentTarget.style.setProperty('--rx', `${((e.clientY - r.top) / r.height - 0.5) * -8}deg`)
              e.currentTarget.style.setProperty('--ry', `${((e.clientX - r.left) / r.width - 0.5) * 10}deg`)
            }}
            onMouseLeave={e => {
              e.currentTarget.style.setProperty('--rx', '14deg')
              e.currentTarget.style.setProperty('--ry', '0deg')
            }}
          >
          <div className="preview" aria-label="Product illustration">
            <div className="previewGlow" aria-hidden="true" />
            <div className="crumbs">
              <span>⌂ ShopNow</span>
              <span className="sep">›</span>
              <span>◌ checkout-flow.mp4</span>
              <span className="illus">Illustration</span>
            </div>
            <div className="previewBody">
              <div className="nodes">
                {[
                  ['🎥', 'Recording', 'Video input', 'Done'],
                  ['✦', 'Gemini', 'Video understanding', 'Done'],
                  ['⏱', 'Timeline', 'Timestamped evidence', 'Done'],
                  ['🐞', 'Findings', 'Severity + repro steps', 'Ready'],
                  ['📄', 'Report', 'Markdown · JSON', 'Ready'],
                  ['⚡', 'Playwright', 'Automation test', 'Generated'],
                  ['🧪', 'Cypress', 'Automation test', 'Generated'],
                  ['📊', 'Dashboard', 'Risk indicator', 'Ready'],
                  ['🔁', 'Retest', 'After the fix', 'Next']
                ].map(([icon, name, sub, status], i) => (
                  <div key={name} className={c('node', 'n' + i)} style={{'--i': i}}>
                    <span className="nodeIcon">{icon}</span>
                    <div className="nodeText">
                      <b>{name}</b>
                      <span>{sub}</span>
                    </div>
                    <span className={c('status', status === 'Next' ? 'muted' : 'ok')}>
                      {status === 'Next' ? '○' : '✓'} {status}
                    </span>
                  </div>
                ))}
              </div>
              <div className="term">
                <div className="termHead">
                  <span>ghostqa · analyze checkout-flow.mp4</span>
                  <span className="status ok">✓ Done</span>
                </div>
                <div className="termBody typing">
                  <div style={{'--d': 1}} className="dim">==&gt; Uploading recording...</div>
                  <div style={{'--d': 2}}>==&gt; Gemini processing video</div>
                  <div style={{'--d': 3}}>==&gt; Analyzing frames and timeline</div>
                  <div style={{'--d': 4}}>==&gt; [0:07] HIGH  Unhandled JS error on submit</div>
                  <div style={{'--d': 5}}>==&gt; [0:02] MED   Missing form validation</div>
                  <div style={{'--d': 6}}>==&gt; Generating Playwright test</div>
                  <div style={{'--d': 7}} className="okText">==&gt; Report ready ✓</div>
                </div>
              </div>
            </div>
          </div>
          </div>
        </section>
      )}

      {(!vidUrl || !result) && (
        <section
          id="how"
          className={c('drop', {dragOver, compact: vidUrl})}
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
                <div className="kicker">Recording</div>
                <h3>{localFile.name}</h3>
                <p className="muted mono small">
                  {(localFile.size / 1048576).toFixed(1)} MB · {localFile.type}
                </p>
                {!busy && (
                  <div className="row">
                    <button className="btn solid big" onClick={analyze}>
                      Analyze video <span aria-hidden="true">›</span>
                    </button>
                    <button className="btn outline" onClick={() => inputRef.current.click()}>
                      Choose another
                    </button>
                  </div>
                )}
                {(busy || logs.length > 0) && (
                  <div className="term live" aria-live="polite">
                    <div className="termHead">
                      <span>ghostqa · analyze {localFile.name}</span>
                      {busy ? (
                        <span className="status run">● Running <Elapsed /></span>
                      ) : (
                        <span className="status err">✕ Failed</span>
                      )}
                    </div>
                    <div className="termBody">
                      {logs.map((l, i) => (
                        <div key={i} className={c({okText: l.kind === 'ok', errText: l.kind === 'err'})}>
                          <span className="dim">{l.t.padStart(5)}s</span> ==&gt; {l.text}
                          {stage === 'uploading' && i === logs.length - 1 && ` ${uploadPct}%`}
                        </div>
                      ))}
                      {busy && <div className="cursor">▍</div>}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="dropInner">
              <h3>Drop a screen recording here</h3>
              <p className="muted">MP4, MOV or WebM · up to {MAX_MB} MB · stays private to your Gemini project</p>
              <div className="row center">
                <button className="btn solid" onClick={() => inputRef.current.click()}>
                  Browse files
                </button>
                <button className="btn outline" onClick={loadSample}>
                  Use sample video
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {error && (
        <div className="errorBox" role="alert">
          <strong>Something went wrong.</strong> {error}
          {localFile && (
            <button className="btn outline small" onClick={analyze}>
              Retry
            </button>
          )}
        </div>
      )}

      {result && (
        <main className="report">
          <header className="reportHead">
            <div>
              <div className="kicker">QA report</div>
              <h2>{localFile?.name}</h2>
              <div className="metaLine mono">
                <span className="status ok">✓ Analyzed</span>
                <span>{result.model}</span>
                <span>{new Date(result.analyzed_at).toLocaleTimeString()}</span>
                <span>{findings.length} findings</span>
              </div>
            </div>
            <div className="row">
              <button className="btn outline" onClick={exportJson}>Export JSON</button>
              <button className="btn outline" onClick={() => { findings.forEach(createJira); download('ghostqa-jira-import.csv', findingsToJiraCsv(findings), 'text/csv') }}>Create all Jira tickets</button>
              <button className="btn outline" onClick={exportAllMd}>Download report</button>
              <button className="btn solid" onClick={() => inputRef.current.click()}>New analysis</button>
            </div>
          </header>

          <section className="kpis">
            <div className="kpi">
              <span className="kpiLabel">Risk indicator</span>
              <span className="kpiValue">{score}<small>/100</small></span>
              <div className="meter"><span style={{width: `${score}%`}} /></div>
              <span className="kpiHint">AI-estimated, not a certified metric</span>
            </div>
            {SEVERITIES.map(s => (
              <div key={s} className="kpi">
                <span className="kpiLabel">
                  <span className={c('dot', sevClass(s))} /> {s}
                </span>
                <span className="kpiValue">{counts[s]}</span>
              </div>
            ))}
          </section>

          <section className="summaryCard">
            <div className="kicker">Summary</div>
            <p className="lead">{result.analysis_summary}</p>
            <p className="muted small">{result.application_summary}</p>
            <div className="cats">
              {categories.map(([k, v]) => (
                <span key={k} className="tag">{k} <b>{v}</b></span>
              ))}
            </div>
          </section>

          <section className="workspace">
            <div className="left">
              <div className="panel videoPanel">
                <div className="vidWrap" style={{aspectRatio: aspect}}>
                  <video
                    ref={videoRef}
                    src={vidUrl}
                    controls
                    onLoadedMetadata={e => {
                      setDuration(e.target.duration)
                      if (e.target.videoWidth) setAspect(e.target.videoWidth / e.target.videoHeight)
                    }}
                    onTimeUpdate={e => setCurrentTime(e.target.currentTime)}
                  />
                  {findings
                    .filter(
                      f =>
                        f.box_2d &&
                        f.timestamp_seconds != null &&
                        (f.id === selectedId || f.id === nowId) &&
                        Math.abs(currentTime - f.timestamp_seconds) < 2
                    )
                    .map(f => {
                      const [y0, x0, y1, x1] = f.box_2d
                      return (
                        <div
                          key={f.id}
                          className={c('bugBox', sevClass(f.severity))}
                          style={{top: `${y0 / 10}%`, left: `${x0 / 10}%`, height: `${(y1 - y0) / 10}%`, width: `${(x1 - x0) / 10}%`}}
                        >
                          <span className="bugBoxLabel">{f.id} · {f.severity}</span>
                        </div>
                      )
                    })}
                </div>
                <div className="timeline">
                  <div className="playhead" style={{left: `${(currentTime / (duration || 1)) * 100}%`}} />
                  {findings
                    .filter(f => f.timestamp_seconds != null)
                    .map(f => (
                      <button
                        key={f.id}
                        aria-label={`Jump to ${f.id} at ${formatTime(f.timestamp_seconds)}: ${f.title}`}
                        title={`${formatTime(f.timestamp_seconds)} · ${f.title}`}
                        className={c('marker', sevClass(f.severity), {active: f.id === selectedId})}
                        style={{left: `${Math.min(100, (f.timestamp_seconds / (duration || 1)) * 100)}%`}}
                        onClick={() => seek(f)}
                      />
                    ))}
                </div>
              </div>

              <div className="panel findingsPanel">
                <div className="panelHead">
                  <span>Findings</span>
                  <div className="seg">
                    {['All', ...SEVERITIES].map(s => (
                      <button key={s} aria-pressed={filter === s} className={c({active: filter === s})} onClick={() => setFilter(s)}>
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="findingRows">
                  {visible.length === 0 && (
                    <div className="empty">
                      {findings.length === 0
                        ? 'Gemini found no visible defects in this recording.'
                        : 'No findings at this severity.'}
                    </div>
                  )}
                  {visible.map(f => (
                    <button
                      key={f.id}
                      aria-current={f.id === selectedId ? 'true' : undefined}
                      className={c('findingRow', {active: f.id === selectedId, now: f.id === nowId})}
                      onClick={() => seek(f)}
                    >
                      <span className="mono ts">{tsLabel(f)}</span>
                      <span className={c('badge', sevClass(f.severity))}>{f.severity}</span>
                      <span className="frTitle">
                        {f.title}
                        <span className="frMeta mono">{f.id} · {f.category}</span>
                      </span>
                      {f.id === nowId ? (
                        <span className="status run">● On screen</span>
                      ) : (
                        <span className="mono conf">{Math.round(f.confidence * 100)}%</span>
                      )}
                    </button>
                  ))}
                </div>
              </div>

              <div className="panel askPanel">
                <div className="panelHead">
                  <span>Ask the recording</span>
                  <span className="mono muted small">Gemini video Q&amp;A</span>
                </div>
                <div className="askBody">
                  {askLog.length === 0 && (
                    <div className="askSuggest">
                      {['Why did the main action fail?', 'What did the user do before the first error?', 'Which screens look visually broken?'].map(q => (
                        <button key={q} className="chipBtn" onClick={() => ask(q)}>{q}</button>
                      ))}
                    </div>
                  )}
                  {askLog.map((m, i) => (
                    <div key={i} className="qa">
                      <div className="q"><span className="mono dim">you ›</span> {m.q}</div>
                      {m.loading ? (
                        <div className="a mono muted">Gemini is watching<span className="cursor">▍</span></div>
                      ) : m.error ? (
                        <div className="a errText">{m.error}</div>
                      ) : (
                        <div className="a">
                          <p>{m.answer}</p>
                          <div className="refs">
                            {m.references.map((r, j) => (
                              <button key={j} className="refChip" onClick={() => seekTo(r.timestamp_seconds)}>
                                <span className="mono">{formatTime(r.timestamp_seconds)}</span> {r.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                <form
                  className="askForm"
                  onSubmit={e => {
                    e.preventDefault()
                    ask()
                  }}
                >
                  <input
                    aria-label="Ask a question about the recording"
                    placeholder="Ask anything about this recording…"
                    value={askQ}
                    onChange={e => setAskQ(e.target.value)}
                  />
                  <button className="btn solid small" type="submit" disabled={!askQ.trim()}>Ask</button>
                </form>
              </div>
            </div>

            <div className="right">
              {selected ? (
                <article className="panel reportCard">
                  <div className="rcHead">
                    <div>
                      <div className="mono muted small">{selected.id}</div>
                      <h3>{selected.title}</h3>
                    </div>
                    <span className={c('badge', 'big', sevClass(selected.severity))}>{selected.severity}</span>
                  </div>

                  <dl className="props">
                    <dt>Status</dt>
                    <dd><span className={c('status', selected.finding_type === 'observed' ? 'err' : selected.finding_type === 'suspected' ? 'warn' : 'info')}>● {selected.finding_type}</span></dd>
                    <dt>Timestamp</dt>
                    <dd className="mono">
                      <button className="linkBtn" onClick={() => seek(selected)}>
                        {selected.timestamp_seconds != null ? formatTime(selected.timestamp_seconds) : 'unavailable'}
                      </button>{' '}
                      <span className="muted">({selected.timestamp_precision})</span>
                    </dd>
                    <dt>Category</dt>
                    <dd>{selected.category}</dd>
                    <dt>Confidence</dt>
                    <dd>
                      <span className="confBar"><span style={{width: `${Math.round(selected.confidence * 100)}%`}} /></span>
                      <span className="mono">{Math.round(selected.confidence * 100)}%</span>
                    </dd>
                    {selected.page_or_screen && (
                      <>
                        <dt>Screen</dt>
                        <dd>{selected.page_or_screen}</dd>
                      </>
                    )}
                  </dl>

                  <section className="rcSection">
                    <h4>Description</h4>
                    <p>{selected.description}</p>
                  </section>

                  <section className="rcSection twoCol">
                    <div className="ea expected">
                      <h4>Expected</h4>
                      <p>{selected.expected_behavior}</p>
                    </div>
                    <div className="ea actual">
                      <h4>Actual</h4>
                      <p>{selected.observed_behavior}</p>
                    </div>
                  </section>

                  <section className="rcSection">
                    <h4>Steps to reproduce</h4>
                    <ol className="steps">
                      {selected.reproduction_steps.map((s, i) => (
                        <li key={i}><span className="mono stepN">{String(i + 1).padStart(2, '0')}</span>{s}</li>
                      ))}
                    </ol>
                  </section>

                  <section className="rcSection">
                    <h4>Video evidence</h4>
                    <blockquote className="evidence">
                      <span className="mono">[{tsLabel(selected)}]</span> {selected.evidence}
                    </blockquote>
                  </section>

                  <section className="rcSection">
                    <h4>Suggested fix</h4>
                    <p>{selected.suggested_fix}</p>
                  </section>

                  <div className="row">
                    <button className="btn outline small" onClick={() => copyText(bugToMarkdown(selected)).then(() => notify('Bug report copied'))}>Copy report</button>
                    <button className="btn outline small" onClick={() => copyText(selected.reproduction_steps.map((s, i) => `${i + 1}. ${s}`).join('\n')).then(() => notify('Steps copied'))}>Copy steps</button>
                    <button className="btn outline small" onClick={() => download(`${selected.id}.md`, bugToMarkdown(selected), 'text/markdown')}>Download .md</button>
                  </div>

                  <section className="jiraBox">
                    <div className="jiraHead">
                      <span className="jiraLogo" aria-hidden="true">◆</span>
                      <b>Jira ticket</b>
                      <span className="mono muted small">Bug · priority {({Critical: 'Highest', High: 'High', Medium: 'Medium', Low: 'Low'})[selected.severity]} · label ghostqa</span>
                    </div>
                    {jira[selected.id]?.key && (
                      <div className="ticket">
                        <div className="tkTop">
                          <span className="tkType" aria-hidden="true">■</span>
                          <a className="tkKey mono" href={jira[selected.id].url || undefined} target="_blank" rel="noreferrer">{jira[selected.id].key}</a>
                          <span className="tkStatus">To Do</span>
                        </div>
                        <div className="tkSummary">[{selected.severity}] {selected.title}</div>
                        <div className="tkFields">
                          <span><i>Type</i> Bug</span>
                          <span><i>Priority</i> {({Critical: 'Highest', High: 'High', Medium: 'Medium', Low: 'Low'})[selected.severity]}</span>
                          <span><i>Labels</i> ghostqa, {selected.category.toLowerCase().replace(/[^a-z0-9]+/g, '-')}</span>
                          <span><i>Reporter</i> GhostQA (Gemini)</span>
                          <span><i>Video</i> {tsLabel(selected)}</span>
                        </div>
                        <div className="tkDesc">
                          <b>Steps to reproduce</b>
                          <ol>{selected.reproduction_steps.map((st, i) => <li key={i}>{st}</li>)}</ol>
                          <b>Expected</b> <p>{selected.expected_behavior}</p>
                          <b>Actual</b> <p>{selected.observed_behavior}</p>
                        </div>
                        {jira[selected.id].local && (
                          <div className="muted small">Created in GhostQA. Connect a Jira site (JIRA_* settings) to push tickets live, or import with Jira CSV.</div>
                        )}
                      </div>
                    )}
                    <div className="row">
                      {jira[selected.id]?.key ? (
                        jira[selected.id].url ? (
                          <a className="btn solid small" href={jira[selected.id].url} target="_blank" rel="noreferrer">Open {jira[selected.id].key} in Jira</a>
                        ) : (
                          <button className="btn solid small" onClick={() => download(`${jira[selected.id].key}.txt`, bugToJira(selected), 'text/plain')}>Download {jira[selected.id].key}</button>
                        )
                      ) : (
                        <button className="btn solid small" disabled={jira[selected.id]?.loading} onClick={() => createJira(selected)}>
                          {jira[selected.id]?.loading ? 'Creating…' : 'Create Jira ticket'}
                        </button>
                      )}
                      <button className="btn outline small" onClick={() => copyText(bugToJira(selected)).then(() => notify('Jira ticket copied. Paste into a new Jira issue.'))}>
                        Copy as Jira ticket
                      </button>
                    </div>
                    {jira[selected.id]?.error && <div className="errorBox inline">{jira[selected.id].error}</div>}
                  </section>

                  <section className="automation">
                    <div className="autoHead">
                      <h4>Automation test</h4>
                      <div className="seg">
                        {['playwright', 'cypress'].map(fw => (
                          <button key={fw} aria-pressed={framework === fw} className={c({active: framework === fw})} onClick={() => setFramework(fw)}>
                            {fw === 'playwright' ? 'Playwright' : 'Cypress'}
                          </button>
                        ))}
                      </div>
                    </div>
                    {!test || test.error ? (
                      <>
                        {test?.error && <div className="errorBox inline">{test.error}</div>}
                        <button className="btn solid" onClick={() => genTest(selected)}>
                          Generate Automation Test <span aria-hidden="true">›</span>
                        </button>
                      </>
                    ) : (
                      <div className="term code">
                        <div className="termHead">
                          <span>{framework} · {test.loading ? 'generating…' : jsName(test.filename)}</span>
                          {test.loading ? (
                            <span className="status run">● Generating</span>
                          ) : (
                            <span className="status ok">✓ Generated</span>
                          )}
                        </div>
                        {test.loading ? (
                          <div className="termBody">
                            <div>==&gt; Sending {selected.id} to Gemini...</div>
                            <div className="cursor">▍</div>
                          </div>
                        ) : (
                          <>
                            {test.assumptions.length > 0 && (
                              <div className="assumptions">
                                <div className="kicker">Assumptions to review</div>
                                <ul>
                                  {test.assumptions.map((a, i) => <li key={i}>{a}</li>)}
                                </ul>
                              </div>
                            )}
                            <pre className="codeBody"><code>{test.code}</code></pre>
                            <div className="termFoot">
                              <span className="muted small">Generated by Gemini. Not yet executed against your app.</span>
                              <div className="row">
                                <button className="btn outline small" onClick={() => copyText(test.code).then(() => notify('Code copied'))}>Copy</button>
                                <button className="btn outline small" onClick={() => download(jsName(test.filename), test.code, 'text/javascript')}>Download .js</button>
                                <button className="btn outline small" onClick={() => genTest(selected)}>Regenerate</button>
                              </div>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </section>
                </article>
              ) : (
                <div className="panel empty">Select a finding to see its report.</div>
              )}
            </div>
          </section>
        </main>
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
        GhostQA · Built with Gemini · Findings are AI-generated from visual evidence and should be verified by a tester.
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
  return <span className="elapsed">{secs}s</span>
}
