import { Request, Response } from 'express';
import { prisma } from '../data/database.js';
import { runEvaluatorPipeline } from '../services/evaluatorService.js';
import { Logger } from '../utils/logger.js';
import { AuthenticatedRequest } from '../middleware/authMiddleware.js';
import { createAndSendNotification } from '../services/fcmService.js';

/**
- POST /api/evaluator/analyze
 *
- Body (sudah divalidasi Zod):
-   student_id   – id user atau NIM mahasiswa
-   class_id     – id kelas
-   lecturer_note – catatan dosen (opsional)
 */
export const analyzeStudent = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  const { student_id, class_id, lecturer_note } = req.body;
  const lecturerName = req.user?.name ?? 'Dosen';

  Logger.info(`[Evaluator] Memulai analisis: student=${student_id} kelas=${class_id}`);

  try {
    // ── Jalankan pipeline AI ──────────────────────────────────────────
    const { user, kelas, stats, aiResult } = await runEvaluatorPipeline(
      student_id,
      class_id,
      lecturer_note,
    );

    // ── Susun data untuk disimpan ke tabel evaluasi ───────────────────
    const validKelasId = kelas?.id || class_id;
    const now = new Date();
    const formattedDateText = now.toLocaleDateString('id-ID', {
      timeZone: 'Asia/Jakarta',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });

    const messages = [
      { text: aiResult.ringkasan_analisis, isPositive: aiResult.status_risiko === 'Aman' },
      { text: aiResult.rekomendasi, isPositive: false },
    ];

    const hasNote = typeof lecturer_note === 'string' && lecturer_note.trim().length > 0;

    const dataToSave = {
      kelasId: validKelasId,
      studentName: user.name,
      nilaiAkhir: stats.rataRataNilai,
      trenKehadiran: `${stats.persentaseKehadiran}%`,
      indikatorRisiko: aiResult.status_risiko,
      insightPerforma: aiResult.ringkasan_analisis,
      catatanDosen: hasNote ? lecturer_note.trim() : null,
      dateText: formattedDateText,
      lecturerName,
      messages: JSON.stringify(messages),
      lecturerNote: hasNote ? lecturer_note.trim() : null,
    };

    // ── Simpan sebagai riwayat baru (JANGAN timpa riwayat lama!) ──────
    // Pengecualian: jika dosen baru saja menjalankan analisis AI (<10 menit lalu)
    // tanpa catatan lalu langsung menekan "Simpan Catatan", gabungkan catatan ke
    // riwayat terbaru itu agar tidak dobel dalam 1 sesi yang sama.
    let saved: any;
    if (hasNote) {
      const recentUnnoted = await (prisma as any).evaluasi.findFirst({
        where: {
          kelasId: validKelasId,
          studentName: user.name,
          createdAt: { gte: new Date(now.getTime() - 10 * 60 * 1000) },
          OR: [{ lecturerNote: null }, { lecturerNote: '' }],
        },
        orderBy: { createdAt: 'desc' },
      });

      if (recentUnnoted) {
        saved = await (prisma as any).evaluasi.update({
          where: { id: recentUnnoted.id },
          data: {
            ...dataToSave,
            createdAt: now,
          },
        });
      }
    }

    if (!saved) {
      const evalId = `eval-${user.id}-${validKelasId}-${now.getTime()}`;
      saved = await (prisma as any).evaluasi.create({
        data: {
          id: evalId,
          ...dataToSave,
          createdAt: now,
        },
      });
    }

    Logger.success(`[Evaluator] Evaluasi berhasil disimpan: ${saved.id}`, {
      status: aiResult.status_risiko,
    });

    // Pemicu notifikasi evaluasi AI ke mahasiswa (dengan rate-limit 60 detik)
    try {
      // Cek apakah sudah ada notifikasi evaluasi untuk user ini dalam 60 detik terakhir
      const recentNotif = await (prisma as any).notification.findFirst({
        where: {
          type: 'evaluasi',
          userId: user.id,
          createdAt: { gte: new Date(Date.now() - 60_000) },
        },
      });
      if (!recentNotif) {
        await createAndSendNotification({
          userId: user.id,
          type: 'evaluasi',
          title: `Evaluasi AI Akademik Diperbarui`,
          body: lecturer_note 
            ? `Dosen memberikan catatan: "${lecturer_note}"`
            : `Hasil evaluasi performa akademik terbaru: ${aiResult.status_risiko} (Nilai: ${stats.rataRataNilai})`,
          targetId: saved.id,
          targetType: 'evaluasi',
          payload: {
            evalId: saved.id,
            studentName: user.name,
            kelasId: validKelasId,
          },
        });
      }
    } catch (_) {}

    // ── Kirim response ke frontend ────────────────────────────────────
    return res.status(200).json({
      success: true,
      message: 'Evaluasi AI berhasil dijalankan dan disimpan.',
      data: {
        id: saved.id,
        studentName: user.name,
        nim: user.nim ?? null,
        kelasId: validKelasId,
        status_risiko: aiResult.status_risiko,
        ringkasan_analisis: aiResult.ringkasan_analisis,
        rekomendasi: aiResult.rekomendasi,
        trenKehadiran: dataToSave.trenKehadiran,
        nilaiAkhir: dataToSave.nilaiAkhir,
        lecturerNote: lecturer_note ?? null,
        dateText: dataToSave.dateText,
        lecturerName,
      },
    });
  } catch (err: any) {
    Logger.error('[Evaluator] Pipeline gagal', err);
    return res.status(500).json({
      success: false,
      message: err?.message || 'Terjadi kesalahan saat menjalankan evaluasi AI.',
    });
  }
};

export default { analyzeStudent };
