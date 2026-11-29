// Datos del proyecto de Supabase (la "nube" donde se guardan los datos).
// Mira GUIA.md, paso 1, para saber de dónde sacar estos dos valores.
// Si se dejan vacíos, la app funciona igual pero solo guarda en el dispositivo.
export const CONFIG = {
  url: 'https://oidjjinttcxhrqwrrbdh.supabase.co',   // ejemplo: 'https://abcdefgh.supabase.co'
  key: 'sb_publishable_OwdmkbOiymSGVkCKE-TzxQ_UWZpfBTc',   // la clave "publishable" o "anon public"
  // Dirección del «lector de tiendas» (lector-tiendas-worker.js, ver GUIA.md). Vacía = solo lee tiendas la app Android
  reader: 'https://lector-tiendas.anuskaeg.workers.dev',
};
