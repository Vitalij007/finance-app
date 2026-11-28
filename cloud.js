// Вхід і збереження даних в обліковому записі (Firebase від Google).
// Кожен користувач бачить лише свій документ: users/<його id>. Це гарантують правила бази (firestore.rules).
import { firebaseConfig } from './firebase-config.js';

const V = '11.0.2';
const base = `https://www.gstatic.com/firebasejs/${V}/`;

if (!firebaseConfig || !firebaseConfig.apiKey) {
  window.App.setupNeeded();
} else {
  start().catch(err => { console.error(err); window.App.cloudError(); });
}

async function start() {
  const { initializeApp } = await import(base + 'firebase-app.js');
  const authMod = await import(base + 'firebase-auth.js');
  const fs = await import(base + 'firebase-firestore.js');

  const app = initializeApp(firebaseConfig);
  const auth = authMod.getAuth(app);
  auth.languageCode = 'uk';
  await authMod.setPersistence(auth, authMod.browserLocalPersistence);
  const db = fs.initializeFirestore(app, {
    localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() })
  });

  let unsub = null, timer = null, pending = null, user = null;

  window.Cloud = {
    async signInGoogle() {
      const provider = new authMod.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      // Лише вікно входу (popup). Перехід на іншу сторінку (redirect) не працює в Safari на сайтах github.io.
      try { await authMod.signInWithPopup(auth, provider); }
      catch (e) { if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') throw e; }
    },
    hasPassword: () => !!(user && user.providerData.some(p => p.providerId === 'password')),
    async setPassword(pass) {
      if (!user) return;
      if (user.providerData.some(p => p.providerId === 'password')) return authMod.updatePassword(user, pass);
      const cred = authMod.EmailAuthProvider.credential(user.email, pass);
      await authMod.linkWithCredential(user, cred);
    },
    async signInEmail(email, pass, create) {
      if (create) await authMod.createUserWithEmailAndPassword(auth, email, pass);
      else await authMod.signInWithEmailAndPassword(auth, email, pass);
    },
    resetPassword: email => authMod.sendPasswordResetEmail(auth, email),
    signOut: () => authMod.signOut(auth),
    save(state) {
      if (!user) return;
      pending = state;
      clearTimeout(timer);
      timer = setTimeout(flush, 400);
    },
    async wipe() {
      if (user) await fs.deleteDoc(fs.doc(db, 'users', user.uid));
    },
    email: () => user && user.email
  };

  function flush() {
    if (!user || !pending) return;
    const json = JSON.stringify(pending); pending = null;
    fs.setDoc(fs.doc(db, 'users', user.uid), { json, updatedAt: fs.serverTimestamp() })
      .catch(e => { console.error(e); window.App.saveError(); });
  }
  addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });


  authMod.onAuthStateChanged(auth, u => {
    if (unsub) { unsub(); unsub = null; }
    user = u;
    if (!u) return window.App.signedOut();
    window.App.signedIn(u.email || '');
    unsub = fs.onSnapshot(fs.doc(db, 'users', u.uid), snap => {
      if (snap.metadata.hasPendingWrites || pending) return; // це наші власні зміни, вони вже на екрані
      let data = null;
      if (snap.exists()) { try { data = JSON.parse(snap.data().json); } catch (e) {} }
      window.App.remoteData(data);
    }, e => { console.error(e); window.App.cloudError(); });
  });
}
