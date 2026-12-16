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
    const prompt =
      `<s>[INST] Soal: ${soal}\n` +
      `Output yang diharapkan: ${expectedOutput}\n\n` +
      `Kode siswa:\n\`\`\`python\n${studentCode}\n\`\`\`\n\n` +
      `Nilai kode siswa ini dan berikan feedback (maksimal 100 kata).\n\n`+
      `Aturan penilaian:\n` +
      `- Jalankan kode secara mental dan bandingkan dengan output yang diharapkan.\n` +
      `- Jika output salah atau soal tidak dikerjakan, fungsionalitas, logika, dan konsep maksimal 30.\n` +
      `- Gaya dan sintaks yang benar tidak boleh menutupi jawaban yang salah.\n` + 
      `[/INST]`;

    const { response: raw, duration } = await this.callOllama(prompt);
    const parsed = this.parseAssessmentResponse(raw);

    const result: OllamaAssessmentResult = {
      aiScore: parsed.aiScore,
      overallScore: parsed.overallScore,
      flagOverride: false,
      aiSuggestion: parsed.aiSuggestion,
      aiFinishTime: this.secondsToTimeValue(duration).toISOString().slice(11, 19),
      hintUsage,
      level: this.checkLevel(parsed.overallScore, hintUsage),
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
    const body: OllamaGenerateRequest = {
      model: this.ollamaModel,
      prompt,
      stream: false,
      ...(systemContext ? { system: systemContext } : {}),
      options: {
        num_predict: 512,
        temperature: 0.3,
        repeat_penalty: 1.2,
        repeat_last_n: 64,
      },
    };
    this.logger.log(`Calling Ollama [${this.ollamaModel}] at ${url}`);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 600000); // 600 second timeout
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err: any) {
      if (err.name === 'AbortError') {
        this.logger.error('Ollama request timed out after 120s');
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
    if (!response.ok) {
      const text = await response.text();
      this.logger.error(`Ollama returned ${response.status}: ${text}`);
      throw new InternalServerErrorException(
        `Ollama error (${response.status}): ${text}`,
      );
    }
    const data = (await response.json()) as OllamaGenerateResponse;
    const durationSec = data.total_duration
      ? data.total_duration / 1e9
      : (Date.now() - startTime) / 1000;

    return {
      response: data.response,
      duration: durationSec,
    };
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
