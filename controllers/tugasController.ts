import { Request, Response } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { prisma } from '../data/database.js';
import { validateJudulTugas } from '../dtos/tugas.dto.js';
import { createAndSendNotification } from '../services/fcmService.js';
import { uploadFileToCloudinary } from '../services/cloudinaryService.js';

const LAMPIRAN_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.rtf': 'application/rtf',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.json': 'application/json',
  '.sql': 'text/plain',
  '.py': 'text/plain',
  '.js': 'text/javascript',
  '.ts': 'text/plain',
  '.html': 'text/html',
  '.css': 'text/css',
};

function getCandidateUploadDirs(): string[] {
  const dirs = [
    path.join(process.cwd(), 'uploads', 'tugas'),
    path.join(os.tmpdir(), 'uploads', 'tugas'),
  ];
  return Array.from(new Set(dirs));
}

function findLocalAttachmentPath(fileNameOrUrl?: string | null, displayName?: string | null): string | null {
  const dirs = getCandidateUploadDirs();

  // 1. Cek nama file persis dari lampiranUrl (mis. /uploads/tugas/P13_desain_UI-1795606814420-432534.pptx)
  if (fileNameOrUrl && !/^https?:\/\//i.test(fileNameOrUrl)) {
    const baseFromUrl = path.basename(fileNameOrUrl.split('?')[0]);
    for (const dir of dirs) {
      const candidate = path.join(dir, baseFromUrl);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }

  // 2. Cocokkan berdasarkan nama dasar file (mengabaikan suffix timestamp Multer)
  const targetName = displayName || (fileNameOrUrl ? path.basename(fileNameOrUrl) : '');
  const baseSub = path.parse(targetName).name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!baseSub) return null;

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    const filesOnDisk = fs.readdirSync(dir);
    const matched = filesOnDisk.find((f) => {
      const baseDisk = path.parse(f).name.toLowerCase().replace(/[^a-z0-9]/g, '');
      return baseDisk === baseSub || baseDisk.startsWith(baseSub) || baseDisk.includes(baseSub);
    });
    if (matched) {
      return path.join(dir, matched);
    }
  }
  return null;
}

async function resolveTugasAttachmentBuffer(tugas: {
  lampiran?: string | null;
  lampiranNama?: string | null;
  lampiranUrl?: string | null;
}): Promise<{ buffer: Buffer; fileName: string; mimeType: string } | null> {
  const fileName = tugas.lampiranNama || tugas.lampiran || (tugas.lampiranUrl ? path.basename(tugas.lampiranUrl.split('?')[0]) : 'lampiran');

  const localPath = findLocalAttachmentPath(tugas.lampiranUrl, fileName);
  if (localPath) {
    const ext = path.extname(localPath).toLowerCase() || path.extname(fileName).toLowerCase();
    return {
      buffer: fs.readFileSync(localPath),
      fileName,
      mimeType: LAMPIRAN_MIME[ext] || 'application/octet-stream',
    };
  }

  if (tugas.lampiranUrl && /^https?:\/\//i.test(tugas.lampiranUrl)) {
    try {
      const remote = await fetch(tugas.lampiranUrl);
      if (remote.ok) {
        const ext = path.extname(fileName).toLowerCase() || path.extname(tugas.lampiranUrl.split('?')[0]).toLowerCase();
        const remoteMime = remote.headers.get('content-type');
        return {
          buffer: Buffer.from(await remote.arrayBuffer()),
          fileName,
          mimeType: LAMPIRAN_MIME[ext] || remoteMime || 'application/octet-stream',
        };
      }
    } catch (_) {}
  }

  return null;
}

// Mengambil semua data tugas
export const getAllTugas = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { category, kelasId, class_id } = req.query;
    const where: any = {};
    if (category) where.category = String(category);
    if (kelasId || class_id) where.kelasId = String(kelasId || class_id);

    const tugasList = await prisma.tugas.findMany({
      where,
      include: {
        kelas: {
          include: {
            mataKuliah: true,
            dosen: true,
          },
        },
        pengumpulan: {
          include: {
            siswa: true,
          },
        },
      },
      orderBy: { deadline: 'asc' },
    });

    const totalMahasiswa = await prisma.user.count({ where: { role: 'mahasiswa' } });

    const currentUserId = (req as any).user?.id || (req.query.studentId as string) || null;

    const formatted = tugasList.map((t: any) => {
      const submissions = t.pengumpulan || [];
      const realSubmittedCount = submissions.length;
      const unratedCount = submissions.filter(
        (p: any) => p.statusPenilaian === 'Belum Dinilai' || p.nilai === null || p.nilai === undefined
      ).length;

      const mySubmission = currentUserId
        ? submissions.find((p: any) => p.studentId === currentUserId)
        : null;
      const isGraded = mySubmission ? (mySubmission.statusPenilaian === 'Sudah Dinilai' || (mySubmission.nilai !== null && mySubmission.nilai !== undefined)) : false;
      const score = mySubmission ? mySubmission.nilai : null;

      // Status tugas untuk UI:
      // 1. Kategori 'selesai' -> 'Selesai'
      // 2. Ada pengumpulan yang belum dinilai -> 'Belum Dinilai'
      // 3. Lainnya -> 'Berjalan'
      let computedStatus = 'Berjalan';
      if (t.category === 'selesai') {
        computedStatus = 'Selesai';
      } else if (realSubmittedCount > 0 && unratedCount > 0) {
        computedStatus = 'Belum Dinilai';
      } else {
        computedStatus = 'Berjalan';
      }

      return {
        id: t.id,
        class_id: t.kelasId,
        kelasId: t.kelasId,
        class_name: t.kelas?.mataKuliah?.nama || 'Mata Kuliah',
        subject: t.kelas?.mataKuliah?.nama || 'Mata Kuliah',
        nama_kelas: t.kelas?.mataKuliah?.nama || 'Mata Kuliah',
        class_code: t.kelas?.kodeGabung || '',
        dosen_name: t.kelas?.dosen?.name || 'Dosen Pengampu',
        title: t.judul,
        judul: t.judul,
        description: t.deskripsi,
        deskripsi: t.deskripsi,
        deadline: t.deadline ? t.deadline.toISOString().split('T')[0] : (t.deadlineText || 'Hari ini'),
        dueDate: t.deadline ? t.deadline.toISOString().split('T')[0] : (t.deadlineText || 'Hari ini'),
        deadline_text: t.deadlineText || 'Hari ini, 23.59',
        deadlineText: t.deadlineText || 'Hari ini, 23.59',
        category: t.category,
        status: computedStatus,
        submittedCount: realSubmittedCount,
        submitted_count: realSubmittedCount,
        totalStudents: totalMahasiswa || 4,
        total_students: totalMahasiswa || 4,
        attachment_name: t.lampiranNama || t.lampiran,
        lampiran_nama: t.lampiranNama || t.lampiran,
        lampiran_url: t.lampiranUrl || ((t.lampiranNama || t.lampiran) ? `/api/tugas/${t.id}/lampiran` : null),
        lampiranNama: t.lampiranNama || t.lampiran,
        lampiranUrl: t.lampiranUrl || ((t.lampiranNama || t.lampiran) ? `/api/tugas/${t.id}/lampiran` : null),
        lampiran: t.lampiran,
        isGraded,
        is_graded: isGraded,
        score,
        nilai: score,
        mySubmission: mySubmission ? {
          id: mySubmission.id,
          fileName: mySubmission.fileName,
          fileUrl: mySubmission.fileUrl,
          linkRepo: mySubmission.linkRepo,
          status: mySubmission.status,
          nilai: mySubmission.nilai,
          statusPenilaian: mySubmission.statusPenilaian,
        } : null,
        created_at: t.createdAt,
        createdAt: t.createdAt,
      };
    });

    return res.status(200).json(formatted);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || err });
  }
};

// Mengambil detail tugas berdasarkan ID
export const getTugasById = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { id } = req.params;
    const t = await prisma.tugas.findUnique({
      where: { id: String(id) },
      include: {
        kelas: {
          include: {
            mataKuliah: true,
            dosen: true,
          },
        },
        pengumpulan: {
          include: {
            siswa: true,
          },
        },
      },
    });

    if (!t) {
      return res.status(404).json({ success: false, message: 'Tugas tidak ditemukan' });
    }

    const submissions = t.pengumpulan || [];
    const realSubmittedCount = submissions.length;
    const unratedCount = submissions.filter(
      (p: any) => p.statusPenilaian === 'Belum Dinilai' || p.nilai === null || p.nilai === undefined
    ).length;

    let computedStatus = 'Berjalan';
    if (t.category === 'selesai') {
      computedStatus = 'Selesai';
    } else if (realSubmittedCount > 0 && unratedCount > 0) {
      computedStatus = 'Belum Dinilai';
    } else {
      computedStatus = 'Berjalan';
    }

    const totalMahasiswa = await prisma.user.count({ where: { role: 'mahasiswa' } });

    const currentUserId = (req as any).user?.id || (req.query.studentId as string) || null;
    const mySubmission = currentUserId
      ? submissions.find((p: any) => p.studentId === currentUserId)
      : null;
    const isGraded = mySubmission ? (mySubmission.statusPenilaian === 'Sudah Dinilai' || (mySubmission.nilai !== null && mySubmission.nilai !== undefined)) : false;
    const score = mySubmission ? mySubmission.nilai : null;

    const formatted = {
      id: t.id,
      class_id: t.kelasId,
      kelasId: t.kelasId,
      class_name: t.kelas?.mataKuliah?.nama || 'Mata Kuliah',
      subject: t.kelas?.mataKuliah?.nama || 'Mata Kuliah',
      nama_kelas: t.kelas?.mataKuliah?.nama || 'Mata Kuliah',
      class_code: t.kelas?.kodeGabung || '',
      dosen_name: t.kelas?.dosen?.name || 'Dosen Pengampu',
      title: t.judul,
      judul: t.judul,
      description: t.deskripsi,
      deskripsi: t.deskripsi,
      deadline: t.deadline ? t.deadline.toISOString().split('T')[0] : (t.deadlineText || 'Hari ini'),
      dueDate: t.deadline ? t.deadline.toISOString().split('T')[0] : (t.deadlineText || 'Hari ini'),
      deadline_text: t.deadlineText || 'Hari ini, 23.59',
      deadlineText: t.deadlineText || 'Hari ini, 23.59',
      category: t.category,
      status: computedStatus,
      submittedCount: realSubmittedCount,
      submitted_count: realSubmittedCount,
      totalStudents: totalMahasiswa || 4,
      total_students: totalMahasiswa || 4,
      attachment_name: t.lampiranNama || t.lampiran,
      lampiran_nama: t.lampiranNama || t.lampiran,
      lampiran_url: t.lampiranUrl || ((t.lampiranNama || t.lampiran) ? `/api/tugas/${t.id}/lampiran` : null),
      lampiranNama: t.lampiranNama || t.lampiran,
      lampiranUrl: t.lampiranUrl || ((t.lampiranNama || t.lampiran) ? `/api/tugas/${t.id}/lampiran` : null),
      lampiran: t.lampiran,
      isGraded,
      is_graded: isGraded,
      score,
      nilai: score,
      mySubmission: mySubmission ? {
        id: mySubmission.id,
        fileName: mySubmission.fileName,
        fileUrl: mySubmission.fileUrl,
        linkRepo: mySubmission.linkRepo,
        status: mySubmission.status,
        nilai: mySubmission.nilai,
        statusPenilaian: mySubmission.statusPenilaian,
      } : null,
      created_at: t.createdAt,
      createdAt: t.createdAt,
    };

    return res.status(200).json(formatted);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || err });
  }
};

// Menambah tugas baru
export const createTugas = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { class_id, kelasId, title, judul, description, deskripsi, deadline, deadline_text, category, attachment_name } = req.body;
    const taskTitle = (title || judul || '').trim();

    const validation = validateJudulTugas(taskTitle);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: validation.message || 'Judul tugas tidak valid.',
      });
    }

    const rawClassId = String(class_id || kelasId || '');
    let validKelas = rawClassId ? await prisma.kelas.findUnique({ where: { id: rawClassId } }) : null;
    if (!validKelas) {
      validKelas = await prisma.kelas.findFirst();
    }
    const targetKelasId = validKelas ? validKelas.id : 'kelas-ai';

    // Handle file lampiran dari Multer
    const file = req.file;
    let finalLampiranNama = attachment_name || null;
    let finalLampiranUrl: string | null = null;

    if (file) {
      finalLampiranNama = file.originalname;
      const cloudRes = await uploadFileToCloudinary(file.path, 'eduinsight/tugas');
      finalLampiranUrl = cloudRes?.secureUrl || `/uploads/tugas/${file.filename}`;
    } else if (req.body.lampiranUrl || req.body.lampiranNama) {
      finalLampiranUrl = req.body.lampiranUrl || null;
      finalLampiranNama = req.body.lampiranNama || finalLampiranNama;
    }

    const taskDeskripsi = (description || deskripsi || '').trim();

    // Olah deadline date & deadline text agar akurat sesuai input pengguna
    let finalDeadlineDate: Date;
    let finalDeadlineText: string;

    if (deadline) {
      const dateStr = String(deadline).trim();
      if (dateStr.includes('T')) {
        finalDeadlineDate = new Date(dateStr);
      } else {
        finalDeadlineDate = new Date(`${dateStr}T23:59:00`);
        if (isNaN(finalDeadlineDate.getTime())) {
          finalDeadlineDate = new Date(dateStr);
        }
      }

      if (deadline_text && deadline_text.trim()) {
        finalDeadlineText = deadline_text.trim();
      } else {
        const yyyy = finalDeadlineDate.getFullYear();
        const mm = String(finalDeadlineDate.getMonth() + 1).padStart(2, '0');
        const dd = String(finalDeadlineDate.getDate()).padStart(2, '0');
        finalDeadlineText = `${yyyy}-${mm}-${dd} (23:59 WIB)`;
      }
    } else {
      finalDeadlineDate = new Date(Date.now() + 24 * 60 * 60 * 1000);
      finalDeadlineText = deadline_text || 'Hari ini, 23.59';
    }

    const newTugas = await prisma.tugas.create({
      data: {
        id: `tugas-${Date.now()}`,
        kelasId: targetKelasId,
        judul: taskTitle,
        deskripsi: taskDeskripsi,
        deadline: finalDeadlineDate,
        deadlineText: finalDeadlineText,
        category: category || 'segera',
        lampiran: finalLampiranNama,
        lampiranNama: finalLampiranNama,
        lampiranUrl: finalLampiranUrl,
      },
    });

    // Pemicu notifikasi ke mahasiswa
    try {
      const kelasData = await prisma.kelas.findUnique({
        where: { id: targetKelasId },
        include: { mataKuliah: true },
      });
      const className = kelasData?.mataKuliah?.nama || 'Mata Kuliah';

      await createAndSendNotification({
        type: 'tugas',
        title: `Tugas Baru: ${taskTitle}`,
        body: `Dosen menambahkan tugas "${taskTitle}" (${className}). Deadline: ${newTugas.deadlineText || 'Hari ini, 23.59'}`,
        targetId: newTugas.id,
        targetType: 'tugas',
        payload: {
          taskTitle: taskTitle,
          className: className,
          taskId: newTugas.id,
        },
      });
    } catch (errNotif) {
      console.error('[Notification Error]:', errNotif);
    }

    return res.status(201).json({
      success: true,
      message: 'Tugas berhasil ditambahkan',
      id: newTugas.id,
      data: newTugas,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || err });
  }
};

// Mengubah tugas
export const updateTugasCategory = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { id } = req.params;
    const { category, title, judul, description, deskripsi, deadline, deadline_text, attachment_name } = req.body;

    const dataToUpdate: any = {};
    if (category) dataToUpdate.category = category;
    if (title || judul) dataToUpdate.judul = title || judul;
    if (description !== undefined || deskripsi !== undefined) dataToUpdate.deskripsi = description || deskripsi || '';
    if (deadline) dataToUpdate.deadline = new Date(deadline);
    if (deadline_text) dataToUpdate.deadlineText = deadline_text;
    if (attachment_name !== undefined) dataToUpdate.lampiran = attachment_name;

    if (Object.keys(dataToUpdate).length === 0) {
      return res.status(400).json({ success: false, message: 'Tidak ada data untuk diperbarui!' });
    }

    await prisma.tugas.update({
      where: { id: String(id) },
      data: dataToUpdate,
    });

    return res.status(200).json({ success: true, message: 'Data tugas berhasil diperbarui' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || err });
  }
};

// Menghapus tugas
export const deleteTugas = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { id } = req.params;
    const existingTugas = await prisma.tugas.findUnique({ where: { id: String(id) } });
    await prisma.tugas.delete({ where: { id: String(id) } });

    if (existingTugas) {
      try {
        await createAndSendNotification({
          type: 'tugas',
          title: `Tugas Dihapus`,
          body: `Tugas "${existingTugas.judul}" telah dihapus oleh dosen.`,
          targetId: String(id),
          targetType: 'tugas',
          payload: {
            taskTitle: existingTugas.judul,
            taskId: existingTugas.id,
          },
        });
      } catch (errNotif) {}
    }

    return res.status(200).json({ success: true, message: `Tugas dengan ID ${id} berhasil dihapus` });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || err });
  }
};

// Mengirim file lampiran dosen langsung (stream dari disk lokal atau proxy Cloudinary agar bebas CORS)
export const serveLampiranTugas = async (req: Request, res: Response): Promise<any> => {
  try {
    const { id } = req.params;
    const tugas = await prisma.tugas.findUnique({ where: { id: String(id) } });
    if (!tugas) {
      return res.status(404).json({ success: false, message: 'Tugas tidak ditemukan' });
    }

    const resolved = await resolveTugasAttachmentBuffer(tugas);
    if (resolved) {
      res.setHeader('Content-Type', resolved.mimeType);
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${encodeURIComponent(resolved.fileName)}"`,
      );
      return res.status(200).send(resolved.buffer);
    }

    if (tugas.lampiranUrl && /^https?:\/\//i.test(tugas.lampiranUrl)) {
      return res.redirect(tugas.lampiranUrl);
    }

    return res.status(404).json({
      success: false,
      message: 'Berkas lampiran dosen belum tersedia di server',
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || err });
  }
};

// Mengirim file lampiran dosen berdasarkan nama file (/api/tugas/lampiran/:filename)
export const serveLampiranByFilename = async (req: Request, res: Response): Promise<any> => {
  try {
    const rawName = decodeURIComponent(String(req.params.filename || ''));
    const localPath = findLocalAttachmentPath(rawName, rawName);
    if (localPath) {
      const ext = path.extname(localPath).toLowerCase();
      res.setHeader('Content-Type', LAMPIRAN_MIME[ext] || 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(rawName)}"`);
      return res.status(200).send(fs.readFileSync(localPath));
    }

    const matchedTugas = await prisma.tugas.findFirst({
      where: {
        OR: [
          { lampiranNama: rawName },
          { lampiran: rawName },
        ],
      },
    });
    if (matchedTugas) {
      const resolved = await resolveTugasAttachmentBuffer(matchedTugas);
      if (resolved) {
        res.setHeader('Content-Type', resolved.mimeType);
        res.setHeader(
          'Content-Disposition',
          `inline; filename="${encodeURIComponent(resolved.fileName)}"`,
        );
        return res.status(200).send(resolved.buffer);
      }
      if (matchedTugas.lampiranUrl && /^https?:\/\//i.test(matchedTugas.lampiranUrl)) {
        return res.redirect(matchedTugas.lampiranUrl);
      }
    }

    return res.status(404).json({
      success: false,
      message: 'Berkas lampiran tidak ditemukan di server',
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || err });
  }
};

// Mengirim isi lampiran dosen dalam JSON base64 (kebal CORS / intercept download manager)
export const previewLampiranTugas = async (req: Request, res: Response): Promise<any> => {
  try {
    const { id } = req.params;
    const tugas = await prisma.tugas.findUnique({ where: { id: String(id) } });
    if (!tugas) {
      return res.status(404).json({ success: false, message: 'Tugas tidak ditemukan' });
    }

    const resolved = await resolveTugasAttachmentBuffer(tugas);
    if (!resolved) {
      return res.status(404).json({
        success: false,
        message: 'Berkas fisik lampiran tidak ditemukan di server',
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        fileName: resolved.fileName,
        mimeType: resolved.mimeType,
        size: resolved.buffer.length,
        base64: resolved.buffer.toString('base64'),
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || err });
  }
};

export default {
  getAllTugas,
  getTugasById,
  createTugas,
  updateTugasCategory,
  deleteTugas,
  serveLampiranTugas,
  serveLampiranByFilename,
  previewLampiranTugas,
};
