import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PreviousScore,
  Score,
  Scoring,
} from '../../general/score/entities/score.entity';
import { ScoreRepository } from '../../general/score/score.repository';
import { RedisService } from '../../redis/redis.service';
import { ProgressService } from '../../general/progress/progress.service';

interface OllamaGenerateRequest {
  model: string;
  prompt: string;
  stream: false;
  raw?: boolean;
  system?: string;
  options?: {
    num_predict?: number;
    temperature?: number;
    repeat_penalty?: number;
    repeat_last_n?: number;
  };
}

interface OllamaGenerateResponse {
  model: string;
  created_at: string;
  response: string;
  done: boolean;
  done_reason?: string;
  context?: number[];
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  eval_count?: number;
  eval_duration?: number;
}

export interface OllamaAssessmentScores {
  fungsionalitas: number;
  logika: number;
  syntax: number;
  code_style: number;
  dokumentasi: number;
  konsep: number;
}

export interface OllamaAssessmentResult {
  aiScore: OllamaAssessmentScores;
  overallScore: number;
  flagOverride: boolean;
  aiSuggestion: string;
  aiFinishTime: string;
  hintUsage: number;
  level: string;
}

@Injectable()
export class OllamaService {
  private readonly logger = new Logger(OllamaService.name);
  private readonly ollamaUrl: string;
  private readonly ollamaModel: string;
  private readonly levels = [
    { level: 'Novice', min: 0 },
    { level: 'Beginner', min: 50 },
    { level: 'Advance/Beginner', min: 60 },
    { level: 'Advance', min: 70 },
    { level: 'Competent', min: 80 },
    { level: 'Expert', min: 90 },
  ];

  // ---------------------------------------------------------------------
  // Guardrail policy (applied in code, because the model was never trained
  // to obey numeric caps written in the prompt). CONFIRM THESE VALUES WITH
  // THE TEACHER before relying on them.
  // ---------------------------------------------------------------------
  // Student submitted nothing meaningful (e.g. print(''), pass, comments only)
  private static readonly TRIVIAL_FIELD_CAP = 10; // fungsionalitas, logika, konsep
  private static readonly TRIVIAL_OVERALL_CAP = 30;
  // Code ran but output does not match the expected output
  // (only used once an output check is wired in, see assessCode)
  private static readonly WRONG_OUTPUT_FIELD_CAP = 30;
  private static readonly WRONG_OUTPUT_OVERALL_CAP = 55;

  private static readonly REQUEST_TIMEOUT_MS = 600_000;

  constructor(
    private readonly configService: ConfigService,
    private readonly scoreRepository: ScoreRepository,
    private readonly redisService: RedisService,
    private readonly progressService: ProgressService,
  ) {
    this.ollamaUrl = this.configService.get<string>(
      'OLLAMA_URL',
      'http://localhost:11434',
    );
    this.ollamaModel = this.configService.get<string>(
      'OLLAMA_MODEL',
      'codellama',
    );
  }

  async generate(prompt: string, systemContext?: string): Promise<string> {
    const { response } = await this.callOllama(prompt, systemContext);
    return response;
  }

  checkLevel(avgScore: number, hintUsage: number): string {
    let currentLevel = 'Novice';

    switch (hintUsage) {
      case 1:
        return 'Advance/Beginner';
      case 2:
        return 'Beginner';
      case 3:
        return 'Novice';
    }

    for (const { level, min } of this.levels) {
      if (avgScore >= min) {
        if (min !== 0 && avgScore >= min) currentLevel = level;
      }
    }

    return currentLevel;
  }

  async assessCode(
    soal: string,
    expectedOutput: string,
    studentCode: string,
    hintUsage: number,
    testId?: string,
    userId?: string,
    isRetrying: boolean = false,
    retryData: Score | null = null,
  ): Promise<OllamaAssessmentResult> {
    // IMPORTANT: send ONLY the inner prompt. The Ollama model's TEMPLATE is
    //   [INST] {{ .Prompt }} [/INST]
    // so Ollama already adds the [INST] ... [/INST] wrapper (and the BOS token).
    // Adding "<s>[INST] ... [/INST]" here would double-wrap the prompt.
    //
    // The wording below matches the prompt used in training (Phase 3/4).
    // Do not add extra rule blocks: the model was never trained on them.
    const prompt =
      `Soal: ${soal}\n` +
      `Output yang diharapkan: ${expectedOutput}\n\n` +
      `Kode siswa:\n\`\`\`python\n${studentCode}\n\`\`\`\n\n` +
      `Nilai kode siswa ini dan berikan feedback yang membangun dan suportif. ` +
      `Apresiasi usaha siswa dan fokus pada pemahaman konsep, bukan hanya kesalahan teknis kecil.`;

    const { response: raw, duration } = await this.callOllama(prompt);
    const parsed = this.parseAssessmentResponse(raw);

    // Guardrails: the model can score 80+ for an empty submission, so cap
    // scores in code.
    //
    // TODO: run studentCode in an isolated sandbox (no network, time/memory
    // limits; never on the API server itself) and pass the comparison result
    // here: true = output matches expectedOutput, false = does not match.
    // null means "not checked", in which case only the trivial-submission
    // guardrail applies.
    const outputMatches: boolean | null = null;
    const trivial = this.isTrivialSubmission(studentCode);
    const guarded = this.applyGuardrails(
      parsed.aiScore,
      parsed.overallScore,
      trivial,
      outputMatches,
    );

    const result: OllamaAssessmentResult = {
      aiScore: guarded.aiScore,
      overallScore: guarded.overallScore,
      flagOverride: false,
      aiSuggestion: parsed.aiSuggestion,
      aiFinishTime: this.secondsToTimeValue(duration).toISOString().slice(11, 19),
      hintUsage,
      level: this.checkLevel(guarded.overallScore, hintUsage),
    };

    // const result: OllamaAssessmentResult = {
    //   aiScore: {
    //     fungsionalitas: 91,
    //     logika: 90,
    //     syntax: 90,
    //     code_style: 90,
    //     dokumentasi: 90,
    //     konsep: 95,
    //   },
    //   overallScore: 95,
    //   flagOverride: true,
    //   aiSuggestion: 'Niba kamu',
    //   aiFinishTime: new Date().toTimeString().slice(0, 8),
    //   hintUsage,
    //   level: this.checkLevel(82.5, hintUsage),
    // };

    if (testId && userId) {
      await this.progressService.addProgress(userId, testId);
      const { overallScore, ...resultData } = result;

      await this.saveToDb({
        idTest: testId,
        idUser: userId,
        averageScore: Math.round(overallScore),
        status: result.flagOverride
          ? 'Perlu di verifikasi'
          : 'Sudah di Verifikasi',
        uCode: studentCode,
        ...resultData,
        ...(isRetrying && retryData
          ? {
              status: 'Selesai dikerjakan ulang',
              allowRetry: false,
              retryDeadline: null,
              previousScore: this.buildPreviousScore(retryData),
            }
          : {}),
      });

      await this.invalidateCache(userId);
    }

    return result;
  }

  async isTestUnifinish(testId: string, userId: string): Promise<boolean> {
    return await this.progressService.progressUnfinished(userId, testId);
  }

  /**
   * True when the submission has no real content: empty, comments only,
   * `pass`, or print() / print('') / print("") statements only.
   * This is a narrow stopgap. It does NOT catch hardcoded output or unrelated
   * code; running the code against the expected output is the real check.
   */
  private isTrivialSubmission(code: string): boolean {
    const lines = (code ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));

    if (lines.length === 0) return true;

    return lines.every(
      (l) => l === 'pass' || /^print\(\s*(?:(['"])\1)?\s*\)$/.test(l),
    );
  }

  private applyGuardrails(
    scores: OllamaAssessmentScores,
    modelOverall: number,
    trivial: boolean,
    outputMatches: boolean | null,
  ): { aiScore: OllamaAssessmentScores; overallScore: number } {
    if (!trivial && outputMatches !== false) {
      return { aiScore: scores, overallScore: modelOverall };
    }

    const fieldCap = trivial
      ? OllamaService.TRIVIAL_FIELD_CAP
      : OllamaService.WRONG_OUTPUT_FIELD_CAP;
    const overallCap = trivial
      ? OllamaService.TRIVIAL_OVERALL_CAP
      : OllamaService.WRONG_OUTPUT_OVERALL_CAP;

    const capped: OllamaAssessmentScores = {
      ...scores,
      fungsionalitas: Math.min(scores.fungsionalitas, fieldCap),
      logika: Math.min(scores.logika, fieldCap),
      konsep: Math.min(scores.konsep, fieldCap),
    };

    // Recompute the average from the capped fields instead of trusting the
    // model's own "Rata-rata", then apply the overall cap.
    const values = Object.values(capped);
    const recomputed = values.reduce((a, b) => a + b, 0) / values.length;
    const overallScore =
      Math.round(Math.min(recomputed, overallCap) * 100) / 100;

    this.logger.warn(
      `Guardrail applied (${trivial ? 'trivial submission' : 'wrong output'}): ` +
        `model overall ${modelOverall} -> ${overallScore}`,
    );

    return { aiScore: capped, overallScore };
  }

  private async saveToDb(data: any) {
    try {
      console.log(data);
      if (!data.idTest || !data.idUser) return null;
      await this.scoreRepository.createOrUpdate(data);
    } catch (err) {
      this.logger.error('Failed to save score to database', err);
      return null;
    }
  }

  private async invalidateCache(userId?: string): Promise<void> {
    try {
      const patterns = [
        'studycase:*',
        'monitoring:*',
        'dashboard:*',
        'verification:*',
        'profile:*',
      ];
      if (userId) {
        patterns.push(`profile:${userId}*`);
      }
      for (const pattern of patterns) {
        const keys = await this.redisService.getKeysByPattern(pattern);
        if (keys && keys.length > 0) {
          await this.redisService.deleteMany(keys);
        }
      }
    } catch (err) {
      this.logger.warn('Failed to invalidate cache after score save', err);
    }
  }

  private limitWords(text: string, maxWords = 100): string {
    if (!text) return '';
    const trimmed = text.trim();
    const words = trimmed.split(/\s+/);
    if (words.length <= maxWords) {
      return trimmed;
    }
    return words
      .slice(0, maxWords)
      .join(' ')
      .replace(/[,;:\-\s]+$/, '');
  }

  private parseAssessmentResponse(raw: string): {
    aiScore: OllamaAssessmentScores;
    overallScore: number;
    aiSuggestion: string;
  } {
    const scoreKeys: (keyof OllamaAssessmentScores)[] = [
      'fungsionalitas',
      'logika',
      'syntax',
      'code_style',
      'dokumentasi',
      'konsep',
    ];

    const aiScore = {} as OllamaAssessmentScores;

    for (const key of scoreKeys) {
      const match = raw.match(
        new RegExp(`${key}\\s*:\\s*(\\d+(?:\\.\\d+)?)`, 'i'),
      );
      aiScore[key] = match ? parseFloat(match[1]) : 0;
    }

    const overallMatch = raw.match(
      /(?:rata-rata|overallScore|overall\s*score)\s*:\s*(\d+(?:\.\d+)?)/i,
    );
    let overallScore = overallMatch ? parseFloat(overallMatch[1]) : 0;

    if (!overallScore) {
      const scores = Object.values(aiScore);
      const sum = scores.reduce((acc, val) => acc + val, 0);
      overallScore =
        scores.length > 0 ? Math.round((sum / scores.length) * 100) / 100 : 0;
    }

    const feedbackMatch = raw.match(
      /(?:feedback|aiSuggestion|suggestion)\s*:\s*([\s\S]+)/i,
    );
    const rawSuggestion = feedbackMatch
      ? feedbackMatch[1].replace(/<\/s>/g, '').trim()
      : raw.trim();

    const aiSuggestion = this.limitWords(rawSuggestion, 100);

    return { aiScore, overallScore, aiSuggestion };
  }

  private async callOllama(
    prompt: string,
    systemContext?: string,
  ): Promise<{ response: string; duration: number }> {
    const startTime = Date.now();
    const url = `${this.ollamaUrl}/api/generate`;

    // Ollama aborts a generation with "token repeat limit reached" when the
    // model loops on the same token. Retry once with stronger anti-repetition
    // settings before failing the request.
    const attempts = [
      { temperature: 0.3, repeat_penalty: 1.2, repeat_last_n: 64 },
      { temperature: 0.7, repeat_penalty: 1.3, repeat_last_n: 128 },
    ];

    for (let attempt = 0; attempt < attempts.length; attempt++) {
      const body: OllamaGenerateRequest = {
        model: this.ollamaModel,
        prompt,
        stream: false,
        ...(systemContext ? { system: systemContext } : {}),
        options: { num_predict: 512, ...attempts[attempt] },
      };
      this.logger.log(
        `Calling Ollama [${this.ollamaModel}] at ${url} (attempt ${attempt + 1})`,
      );

      const response = await this.postToOllama(url, body);

      if (response.ok) {
        const data = (await response.json()) as OllamaGenerateResponse;
        const durationSec = data.total_duration
          ? data.total_duration / 1e9
          : (Date.now() - startTime) / 1000;
        return { response: data.response, duration: durationSec };
      }

      const text = await response.text();
      const isRepeatAbort =
        response.status === 500 && text.includes('token repeat limit');
      if (isRepeatAbort && attempt < attempts.length - 1) {
        this.logger.warn(
          'Ollama aborted a repeating generation; retrying with a stronger repeat penalty',
        );
        continue;
      }

      this.logger.error(`Ollama returned ${response.status}: ${text}`);
      throw new InternalServerErrorException(
        `Ollama error (${response.status}): ${text}`,
      );
    }

    throw new InternalServerErrorException('Ollama request failed');
  }

  private async postToOllama(
    url: string,
    body: OllamaGenerateRequest,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      OllamaService.REQUEST_TIMEOUT_MS,
    );
    try {
      return await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err: any) {
      if (err.name === 'AbortError') {
        this.logger.error(
          `Ollama request timed out after ${OllamaService.REQUEST_TIMEOUT_MS / 1000}s`,
        );
        throw new InternalServerErrorException(
          'Ollama response timed out. The model is taking too long to generate.',
        );
      }
      this.logger.error('Failed to connect to Ollama', err);
      throw new InternalServerErrorException(
        `Unable to reach Ollama at ${this.ollamaUrl}. Make sure Ollama is running.`,
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private secondsToTimeValue(totalSeconds: number): Date {
    const ms = Math.round(totalSeconds * 1000);
    const hours = Math.floor(ms / 3_600_000) % 24;
    const minutes = Math.floor((ms % 3_600_000) / 60_000);
    const seconds = Math.floor((ms % 60_000) / 1000);
    const millis = ms % 1000;

    const hh = String(hours).padStart(2, '0');
    const mm = String(minutes).padStart(2, '0');
    const ss = String(seconds).padStart(2, '0');
    const sss = String(millis).padStart(3, '0');

    return new Date(`1970-01-01T${hh}:${mm}:${ss}.${sss}Z`);
  }

  private secondsToReadable(totalSeconds: number): string {
    const ms = Math.round(totalSeconds * 1000);
    const hours = Math.floor(ms / 3_600_000) % 24;
    const minutes = Math.floor((ms % 3_600_000) / 60_000);
    const seconds = Math.floor((ms % 60_000) / 1000);

    return `${hours}h ${minutes}m ${seconds}s`;
  }

  private parseJson<T>(value: unknown, fallback: T): T {
    let v: unknown = value;
    for (let i = 0; i < 5 && typeof v === 'string'; i++) {
      try {
        v = JSON.parse(v);
      } catch {
        return fallback;
      }
    }
    return v && typeof v === 'object' ? (v as T) : fallback;
  }

  private buildPreviousScore(retryData: Score): PreviousScore[] {
    const parsed = this.parseJson<unknown>(retryData.previousScore, []);
    const prev = Array.isArray(parsed) ? (parsed as PreviousScore[]) : []; // or Object.values(parsed) if legacy keyed-object rows exist

    return [
      ...prev,
      {
        level: retryData.level,
        averageScore: retryData.averageScore,
        score: this.parseJson<Scoring | null>(
          retryData.teacherScore ?? retryData.aiScore,
          null,
        ),
      },
    ];
  }
}