
import 'dotenv/config';
import { PrismaClient, RoleState } from '@prisma/client';
import * as bcrypt from 'bcrypt';

// Seeder guru PMM.
// Di-assign sebagai wali PMM 3A, 3B, dan 3C.
//
// Aman dijalankan berulang:
// - Tidak membuat akun guru duplikat.
// - Password akun lama tidak diubah.
// - Tidak membuat assignment duplikat.
//
// Env opsional:
// SEED_TEACHER_PASSWORD=password123

const TEACHER = {
  fullName: 'Agus Juhana',
  username: 'pak_agus_dosen',
};

const CLASSES = ['PMM 3A', 'PMM 3B', 'PMM 3C'];

const prisma = new PrismaClient();

async function main() {
  const password = process.env.SEED_TEACHER_PASSWORD || 'password123';

  console.log('Starting PMM teacher seeding...');

  // 1. Find or create Guru role
  let role = await prisma.role.findFirst({
    where: { description: 'Guru' },
  });

  if (!role) {
    role = await prisma.role.create({
      data: { description: 'Guru' },
    });
  }

  // 2. Find existing teacher
  let teacher = await prisma.user.findFirst({
    where: {
      uCredentials: TEACHER.username,
    },
  });

  // Prevent using an existing non-teacher account
  if (teacher && teacher.idRole !== role.id) {
    throw new Error(
      `Username "${TEACHER.username}" sudah dipakai akun non-guru`,
    );
  }

  // 3. Create teacher if not exists
  if (!teacher) {
    const passwordHash = await bcrypt.hash(password, 10);

    teacher = await prisma.user.create({
      data: {
        fullName: TEACHER.fullName,
        uCredentials: TEACHER.username,
        uPassword: passwordHash,
        idRole: role.id,
      },
    });

    console.log(`Guru baru dibuat: ${teacher.fullName}`);
  } else {
    console.log(`Guru sudah tersedia: ${teacher.fullName}`);
  }

  // 4. Assign teacher to each PMM class
  for (const title of CLASSES) {
    console.log(`Processing ${title}...`);

    const kelas = await prisma.class.findFirst({
      where: { title },
    });

    if (!kelas) {
      throw new Error(
        `Kelas "${title}" belum ada. Jalankan seed:mahasiswa dulu.`,
      );
    }

    // Check existing assignment
    const assigned = await prisma.classAssign.findFirst({
      where: {
        idUser: teacher.id,
        idClass: kelas.id,
        state: RoleState.GURU,
      },
    });

    // Create assignment if missing
    if (!assigned) {
      await prisma.classAssign.create({
        data: {
          idUser: teacher.id,
          idClass: kelas.id,
          state: RoleState.GURU,
        },
      });
    }

    // Update wali kelas
    await prisma.class.update({
      where: { id: kelas.id },
      data: {
        waliKelas: teacher.fullName,
      },
    });

    console.log(
      `${teacher.fullName} -> ${title}`,
    );
  }

  console.log('\nPMM teacher seeding completed successfully!');
}

main()
  .catch((error) => {
    console.error('\nSeeding gagal:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
