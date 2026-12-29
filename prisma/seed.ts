import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

try {
  process.loadEnvFile();
} catch {
  // Permite continuar cuando las variables de entorno ya están inyectadas en el sistema
}

const prisma = new PrismaClient();
const BCRYPT_SALT_ROUNDS = 12;

async function main() {
  console.log('🌱 Iniciando carga de datos semilla (seed)...');

  const rolAdmin = await prisma.role.upsert({
    where: { nombre: 'ADMINISTRADOR' },
    update: {},
    create: {
      nombre: 'ADMINISTRADOR',
      descripcion: 'Control total administrativo, gestión de usuarios e índice vectorial',
    },
  });

  const rolSubadmin = await prisma.role.upsert({
    where: { nombre: 'SUBADMINISTRADOR' },
    update: {},
    create: {
      nombre: 'SUBADMINISTRADOR',
      descripcion: 'Gestión documental, carpetas, reindexación, métricas y auditoría (sin acceso a usuarios)',
    },
  });

  console.log('✅ Roles asegurados:', rolAdmin.nombre, rolSubadmin.nombre);

  const ADMIN_DEFAULT_ID = 'c56a4180-65aa-42ec-a945-5fd21dec0538';
  const adminEmail = (process.env.SEED_ADMIN_EMAIL ?? 'admin@correo.uts.edu.co').trim().toLowerCase();
  const existingAdmin = await prisma.usuario.findUnique({
    where: { email: adminEmail },
    select: { id: true, email: true },
  });

  if (existingAdmin) {
    console.log('✅ Usuario Administrador ya existente (se conserva contraseña actual):', existingAdmin.email);
  } else {
    const seedPassword = process.env.SEED_ADMIN_PASSWORD?.trim();
    if (!seedPassword || seedPassword.length < 8) {
      throw new Error(
        'Para crear el administrador inicial debes definir SEED_ADMIN_PASSWORD (mínimo 8 caracteres) en el entorno o archivo .env.'
      );
    }

    const adminPasswordHash = await bcrypt.hash(seedPassword, BCRYPT_SALT_ROUNDS);
    const adminUser = await prisma.usuario.create({
      data: {
        id: ADMIN_DEFAULT_ID,
        rolId: rolAdmin.id,
        nombreCompleto: 'Administrador General UTS',
        email: adminEmail,
        passwordHash: adminPasswordHash, // bcrypt con factor de coste 12
        estadoActivo: true,
      },
    });

    console.log('✅ Usuario Administrador inicial creado:', adminUser.email);
  }

  const carpetaRaiz = await prisma.carpeta.upsert({
    where: { dropboxId: 'id:UzVRN1oRKbMAAAAAAAAABw' },
    update: {},
    create: {
      dropboxId: 'id:UzVRN1oRKbMAAAAAAAAABw',
      nombre: 'BASE_DOCUMENTAL',
      rutaCompleta: '/BASE_DOCUMENTAL',
    },
  });

  console.log('✅ Carpeta raíz asegurada:', carpetaRaiz.nombre);

  console.log('✨ Seed completado exitosamente.');
}

main()
  .catch((e) => {
    console.error('❌ Error ejecutando seed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

