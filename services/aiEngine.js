const crypto = require('node:crypto');

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'have', 'will',
  'must', 'should', 'using', 'create', 'build', 'make', 'task', 'work', 'file', 'project',
  'code', 'data', 'all', 'are', 'was', 'were', 'not', 'but', 'use', 'can', 'need', 'about'
]);

const LEARNING_CATALOG = {
  'AI & Machine Learning': [
    'Model evaluation, cross-validation & overfitting checks',
    'Practice: Build an end-to-end classification pipeline with feature importance report'
  ],
  'Data Science': [
    'Exploratory data analysis, statistical hypothesis testing & clean notebook structure',
    'Practice: Reproduce KPI insights from raw CSV data with clear methodology notes'
  ],
  'Data Analytics': [
    'SQL aggregations, funnel metrics & executive dashboard storytelling',
    'Practice: Create a weekly cohort & anomaly summary report'
  ],
  'Python Development': [
    'Clean modular Python functions, error handling & pytest unit testing',
    'Practice: Refactor script into testable modules with type hints'
  ],
  'Web Development': [
    'Semantic HTML, responsive CSS grid/flexbox & accessible interactive forms',
    'Practice: Build a mobile-first dashboard page with zero horizontal overflow'
  ],
  'Frontend Development': [
    'Component state management, DOM performance & Core Web Vitals optimization',
    'Practice: Implement form validation + optimistic UI state updates'
  ],
  'Backend Development': [
    'REST API design, input validation, SQL parameterization & error handling',
    'Practice: Write transactional endpoint with automated integration tests'
  ],
  'Full Stack Development': [
    'End-to-end API contract design, auth guards & database schema migrations',
    'Practice: Ship a CRUD feature with validation and E2E test coverage'
  ],
  'App Development': [
    'Mobile offline caching, touch ergonomics & responsive viewport adaptation',
    'Practice: Optimize mobile task flow with smooth single-finger scrolling'
  ],
  'UI/UX Design': [
    'Visual hierarchy, contrast accessibility & compact mobile spacing',
    'Practice: Redesign a dense table into clear scannable cards'
  ],
  'Graphic Design': [
    'Brand typography consistency, grid alignment & export asset sizing',
    'Practice: Prepare web + mobile icon variants inside safe zones'
  ],
  'Video Editing': [
    'Pacing, audio normalization, captions & clean export bitrates',
    'Practice: Deliver a concise 60-second product walkthrough with timestamps'
  ],
  'Digital Marketing': [
    'Conversion copywriting, campaign UTM attribution & A/B testing metrics',
    'Practice: Draft a 3-variant landing headline & ROI tracking brief'
  ],
  'Software Testing': [
    'Boundary test cases, regression checklists & reproducible bug reports',
    'Practice: Write automated API & UI assertions for failure edge cases'
  ],
  Cybersecurity: [
    'OWASP Top 10 hardening, RBAC enforcement & least-privilege audits',
    'Practice: Audit endpoints for auth bypass and injection vectors'
  ],
  'Database Management': [
    'Indexing strategy, query tuning & safe zero-downtime schema migrations',
    'Practice: Optimize slow join queries and verify constraint integrity'
  ],
  'Cloud Computing': [
    'Serverless deployment, environment secret isolation & observability',
    'Practice: Configure zero-downtime deploy with health check monitoring'
  ]
};

function tokenizeKeywords(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}

function sha256Hex(raw) {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

function extractTextPreview(fileName = '', base64Data = '') {
  if (!base64Data || typeof base64Data !== 'string') return '';
  const ext = String(fileName).split('.').pop().toLowerCase();
  const textExts = new Set([
    'txt', 'md', 'csv', 'json', 'js', 'ts', 'jsx', 'tsx', 'py', 'html', 'css',
    'sql', 'xml', 'yaml', 'yml', 'log', 'sh', 'env'
  ]);
  const cleanB64 = base64Data.includes(',') ? base64Data.split(',').pop() : base64Data;
  if (!textExts.has(ext)) {
    return `[Binary deliverable: ${fileName}]`;
  }
  try {
    const buf = Buffer.from(cleanB64, 'base64');
    return buf.toString('utf8').replace(/\u0000/g, '').slice(0, 6000);
  } catch {
    return '';
  }
}

/**
 * Recommends the best employees for a task using skill match, experience,
 * verified work quality, and active workload balancing.
 */
function recommendEmployeesForTask({ department = '', requiredSkill = '', employees = [], activeTaskCounts = new Map() }) {
  const targetDept = String(department || '').trim().toLowerCase();
  const targetSkill = String(requiredSkill || department || '').trim().toLowerCase();

  const scored = employees
    .filter((e) => Number(e.is_active ?? 1) === 1)
    .map((emp) => {
      const empDept = String(emp.department || '').toLowerCase();
      const empPrimary = String(emp.primary_skill || '').toLowerCase();
      let skills = Array.isArray(emp.skills) ? emp.skills : [];
      if (!skills.length && emp.skills_json) {
        try {
          skills = JSON.parse(emp.skills_json || '[]');
        } catch {
          skills = [];
        }
      }
      const normSkills = skills.map((s) => String(s).toLowerCase());
      const activeCount = Number(activeTaskCounts.get(emp.emp_code) || 0);
      const exp = Number(emp.experience_years ?? 1);
      const perf = Number(emp.performance_score ?? 100);

      let score = 20;
      const reasons = [];

      if (targetSkill && (normSkills.includes(targetSkill) || empPrimary === targetSkill)) {
        score += 45;
        reasons.push(`Direct skill match (${requiredSkill || emp.primary_skill})`);
      } else if (targetSkill && normSkills.some((s) => s.includes(targetSkill) || targetSkill.includes(s))) {
        score += 30;
        reasons.push(`Related skill match`);
      }

      if (targetDept && empDept === targetDept) {
        score += 20;
        reasons.push(`Department match (${emp.department})`);
      }

      score += Math.min(12, Math.round(exp * 2.5));
      score += Math.round((perf - 50) * 0.2);

      // Workload balancing penalty
      let overloaded = false;
      if (activeCount >= 4) {
        score -= 35;
        overloaded = true;
        reasons.push(`High workload (${activeCount} active tasks)`);
      } else if (activeCount >= 2) {
        score -= activeCount * 5;
        reasons.push(`Current workload: ${activeCount} active`);
      } else {
        score += 8;
        reasons.push(`Available capacity (${activeCount} active)`);
      }

      return {
        emp_code: emp.emp_code,
        name: emp.name,
        department: emp.department,
        primary_skill: emp.primary_skill || skills[0] || emp.department,
        skills,
        experience_years: exp,
        performance_score: perf,
        is_remote: Boolean(Number(emp.is_remote) || emp.work_mode === 'online'),
        active_tasks: activeCount,
        overloaded,
        match_score: Math.max(0, Math.min(100, Math.round(score))),
        reason: reasons.join(' • ') || 'Available team member'
      };
    })
    .sort((a, b) => b.match_score - a.match_score || a.active_tasks - b.active_tasks);

  return {
    recommended: scored[0] || null,
    candidates: scored
  };
}

/**
 * Multi-evidence AI work verification, quality scoring & 70/30 AI policy monitoring.
 * Intentionally avoids claiming any single detector proves exact AI%; inspects process logs,
 * git commits, edit history, similarity/hash duplicates, declared AI%, and requirement alignment.
 */
function evaluateTaskSubmission({ task, submission, sameHashMatches = [], priorSubmissions = [] }) {
  const criteria = Array.isArray(task.evaluation_criteria)
    ? task.evaluation_criteria
    : (() => {
        try {
          return JSON.parse(task.evaluation_criteria_json || '[]');
        } catch {
          return [];
        }
      })();

  const combinedWorkText = [
    submission.deliverable_summary,
    submission.submission_notes,
    submission.file_text_preview,
    submission.work_process_log,
    submission.edit_history_summary
  ].filter(Boolean).join('\n');

  const reqSource = [task.title, task.description, task.expected_output, task.instructions, ...criteria].join(' ');
  const expectedKeywords = Array.from(new Set(tokenizeKeywords(reqSource)));
  const workTokens = new Set(tokenizeKeywords(`${combinedWorkText} ${submission.file_name || ''} ${submission.git_commit_refs || ''}`));

  const matchedKeywords = expectedKeywords.filter((k) => workTokens.has(k));
  const keywordCoverage = expectedKeywords.length ? matchedKeywords.length / expectedKeywords.length : 0.85;

  const hasFile = Boolean(submission.file_name && Number(submission.file_size_bytes || 0) > 0);
  const hasPrOrGit = Boolean(String(submission.github_pr_url || '').trim() || String(submission.git_commit_refs || '').trim());
  const hasProcessLog = String(submission.work_process_log || '').trim().length >= 20;
  const hasEditHistory = String(submission.edit_history_summary || '').trim().length >= 15 || priorSubmissions.length > 0;
  const summaryLen = String(submission.deliverable_summary || '').trim().length;
  const notesLen = String(submission.submission_notes || '').trim().length;
  const duplicateHashOtherTask = sameHashMatches.some((m) => Number(m.task_id) !== Number(task.id));

  // 1. Completion Score (0..25)
  let completionScore = Math.round(keywordCoverage * 18) + (hasFile || hasPrOrGit ? 5 : 0) + (summaryLen >= 25 ? 2 : 0);
  completionScore = Math.max(4, Math.min(25, completionScore));

  // 2. Accuracy Score (0..20)
  let accuracyScore = (hasFile ? 8 : 3) + (summaryLen >= 30 ? 5 : 2) + Math.round(keywordCoverage * 7);
  if (task.is_remote_task && hasPrOrGit) accuracyScore += 2;
  accuracyScore = Math.max(4, Math.min(20, accuracyScore));

  // 3. Quality Score (0..20)
  let qualityScore = (hasFile ? 7 : 2) + (notesLen >= 25 ? 4 : 1) + (hasProcessLog ? 5 : 1) + (hasEditHistory ? 4 : 1);
  qualityScore = Math.max(3, Math.min(20, qualityScore));

  // 4. Originality Score (0..15)
  let originalityScore = 15;
  if (duplicateHashOtherTask) originalityScore -= 11;
  if (!hasProcessLog && !hasEditHistory && !hasPrOrGit) originalityScore -= 4;
  originalityScore = Math.max(2, Math.min(15, originalityScore));

  // 5. Instruction Score (0..10)
  let instructionScore = 4 + (hasFile || hasPrOrGit ? 3 : 0) + (submission.declared_ai_pct !== undefined ? 3 : 0);
  if (task.expected_output && keywordCoverage < 0.25) instructionScore -= 2;
  instructionScore = Math.max(2, Math.min(10, instructionScore));

  // 6. Timeliness Score (0..10) — delayed good work is never auto-rejected
  const deadlineMs = Date.parse(task.deadline_at || '');
  const submittedMs = Date.parse(submission.submitted_at || new Date().toISOString());
  const isDelayed = Number.isFinite(deadlineMs) && submittedMs > deadlineMs;
  const timelinessScore = isDelayed ? 6 : 10;

  const totalScore = Math.max(
    0,
    Math.min(100, completionScore + accuracyScore + qualityScore + originalityScore + instructionScore + timelinessScore)
  );

  // Multi-Evidence AI Usage Monitoring (max 30% permitted AI, min 70% human)
  const declaredAi = Math.max(0, Math.min(100, Number(submission.declared_ai_pct || 0)));
  let estimatedAiSignal = declaredAi;
  const aiIndicators = [];
  const lowerWork = combinedWorkText.toLowerCase();

  // Heuristic signals only — combined with process evidence rather than standalone detection
  const templatePhrases = ['as an ai language model', 'here is a comprehensive', 'certainly! below is', 'in conclusion, this'];
  const foundTemplatePhrase = templatePhrases.some((p) => lowerWork.includes(p));
  if (foundTemplatePhrase) {
    estimatedAiSignal = Math.max(estimatedAiSignal, 65);
    aiIndicators.push('Unedited LLM assistant phrasing detected in submission text');
  }
  if (!hasProcessLog && !hasPrOrGit && !hasEditHistory && (summaryLen > 120 || String(submission.file_text_preview || '').length > 400)) {
    estimatedAiSignal = Math.max(estimatedAiSignal, 42);
    aiIndicators.push('Missing work process log, git commit refs, and edit history for final deliverable');
  }
  if (duplicateHashOtherTask) {
    estimatedAiSignal = Math.max(estimatedAiSignal, 50);
    aiIndicators.push('Uploaded file matches hash of a previous unrelated submission');
  }
  if (declaredAi > 30) {
    aiIndicators.push(`Employee declared ${declaredAi}% AI assistance (exceeds 30% company policy limit)`);
  }

  const effectiveAiPct = Math.round(Math.max(declaredAi, estimatedAiSignal));
  const humanPct = Math.max(0, 100 - effectiveAiPct);
  const aiFlagTriggered = declaredAi > 30 || estimatedAiSignal > 30;
  const policyCompliant = !aiFlagTriggered && !duplicateHashOtherTask;

  const completedRequirements = [];
  const missingRequirements = [];
  const mistakesFound = [...aiIndicators];
  const suggestions = [];

  if (hasFile) completedRequirements.push(`Deliverable file uploaded (${submission.file_name})`);
  else missingRequirements.push('No deliverable file attached');

  if (summaryLen >= 20) completedRequirements.push('Deliverable summary & completion notes provided');
  else missingRequirements.push('Provide clearer deliverable summary explaining work completed');

  if (hasProcessLog) completedRequirements.push('Work process history documented');
  else suggestions.push('Document step-by-step work process notes for transparent review');

  if (hasPrOrGit) completedRequirements.push('Git commit / PR history linked');
  else if (task.is_remote_task) suggestions.push('Attach Git commit IDs or document edit log for stronger digital verification');

  if (keywordCoverage >= 0.4) {
    completedRequirements.push(`Matched ${matchedKeywords.length}/${expectedKeywords.length} task requirement topics`);
  } else if (expectedKeywords.length > 0) {
    missingRequirements.push(`Low alignment with task criteria (${matchedKeywords.length}/${expectedKeywords.length} topic matches)`);
    suggestions.push('Review expected output criteria and address remaining requirements');
  }

  if (criteria.length) {
    for (const c of criteria) {
      const cTokens = tokenizeKeywords(c);
      const hit = cTokens.some((t) => workTokens.has(t));
      if (hit) completedRequirements.push(`Criterion met: ${c}`);
      else missingRequirements.push(`Review criterion: ${c}`);
    }
  }

  if (isDelayed) {
    suggestions.push('Submitted past deadline — quality verified separately from timeliness');
  }

  const evidenceChecked = [
    { source: 'Declared AI Usage', detail: `${declaredAi}% declared (${submission.ai_tools_used || 'None listed'})`, status: declaredAi <= 30 ? 'ok' : 'flagged' },
    { source: 'Work & Process History', detail: hasProcessLog ? 'Process log provided' : 'Missing process log', status: hasProcessLog ? 'ok' : 'warn' },
    { source: 'Git Commits / Edit History', detail: hasPrOrGit ? `Commits/PR: ${submission.git_commit_refs || submission.github_pr_url}` : (hasEditHistory ? 'Version/edit history recorded' : 'No commit or version trail'), status: (hasPrOrGit || hasEditHistory) ? 'ok' : 'warn' },
    { source: 'Originality / Duplicate Hash', detail: duplicateHashOtherTask ? 'Duplicate file hash found in prior task' : `Unique SHA-256 (${String(submission.file_hash || '').slice(0, 12) || 'text'})`, status: duplicateHashOtherTask ? 'flagged' : 'ok' }
  ];

  const status = aiFlagTriggered ? 'flagged' : 'verified';

  return {
    status,
    total_score: totalScore,
    completion_score: completionScore,
    accuracy_score: accuracyScore,
    quality_score: qualityScore,
    originality_score: originalityScore,
    instruction_score: instructionScore,
    timeliness_score: timelinessScore,
    declared_ai_pct: declaredAi,
    estimated_ai_signal_pct: effectiveAiPct,
    human_contribution_pct: humanPct,
    policy_compliant: policyCompliant ? 1 : 0,
    ai_flag_triggered: aiFlagTriggered ? 1 : 0,
    is_delayed: isDelayed,
    confidence_note: 'Multi-evidence verification combines work history, commits, edit logs, originality hash, and declared AI%. Heuristic signals are advisory and require Manager/Admin review before rejection.',
    evidence_checked: evidenceChecked,
    completed_requirements: completedRequirements,
    missing_requirements: missingRequirements,
    mistakes_found: mistakesFound,
    suggestions
  };
}

/**
 * Analyzes an employee's completed work and AI verifications to extract strengths,
 * skill gaps, and tailored learning recommendations.
 */
function analyzeEmployeeSkillsAndLearning({ employee, tasks = [], verifications = [] }) {
  const skillBuckets = new Map();
  const weakAreas = new Set();

  for (const t of tasks) {
    const key = t.required_skill || t.department || employee.department || 'General';
    if (!skillBuckets.has(key)) skillBuckets.set(key, { skill: key, scores: [], count: 0, delayed: 0, flagged: 0 });
    const b = skillBuckets.get(key);
    b.count += 1;
    if (t.latest_score !== null && t.latest_score !== undefined) b.scores.push(Number(t.latest_score));
    if (Number(t.is_delayed) === 1) b.delayed += 1;
    if (t.latest_ai_status === 'flagged') {
      b.flagged += 1;
      weakAreas.add('Transparent human-first workflow & version logging (<=30% AI policy)');
    }
  }

  const skillBreakdown = Array.from(skillBuckets.values()).map((b) => {
    const avg = b.scores.length ? Math.round(b.scores.reduce((s, v) => s + v, 0) / b.scores.length) : null;
    if (avg !== null && avg < 72) weakAreas.add(b.skill);
    if (b.delayed >= 2) weakAreas.add(`${b.skill} (Time estimation & milestone planning)`);
    return { skill: b.skill, tasks: b.count, avg_score: avg, delayed: b.delayed, flagged: b.flagged };
  });

  const strengths = skillBreakdown.filter((s) => s.avg_score !== null && s.avg_score >= 78).map((s) => s.skill);
  const improvementAreas = Array.from(weakAreas);
  const learningRecommendations = [];

  for (const area of improvementAreas) {
    const cleanSkill = area.split(' (')[0];
    const items = LEARNING_CATALOG[cleanSkill] || [
      `Review company quality checklist & step-by-step milestone logging for ${cleanSkill}`,
      `Practice: Break tasks into verifiable commits & attach process evidence`
    ];
    learningRecommendations.push({ area, resources: items });
  }

  if (!learningRecommendations.length && (employee.primary_skill || employee.department)) {
    const base = employee.primary_skill || employee.department;
    learningRecommendations.push({
      area: `Next-Level Growth (${base})`,
      resources: LEARNING_CATALOG[base] || [
        'Mentor junior teammates on documented delivery & peer code/work reviews'
      ]
    });
  }

  const avgScore = verifications.length
    ? Math.round(verifications.reduce((s, v) => s + Number(v.total_score || 0), 0) / verifications.length)
    : Number(employee.performance_score ?? 100);

  return {
    overall_score: avgScore,
    strengths,
    improvement_areas: improvementAreas,
    skill_breakdown: skillBreakdown,
    learning_recommendations: learningRecommendations
  };
}

module.exports = {
  sha256Hex,
  extractTextPreview,
  recommendEmployeesForTask,
  evaluateTaskSubmission,
  analyzeEmployeeSkillsAndLearning
};
