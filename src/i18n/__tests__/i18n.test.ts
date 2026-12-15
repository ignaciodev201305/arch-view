import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../en';
import { es } from '../es';
import {
  I18nProvider,
  createTranslator,
  detectInitialLocale,
  translate,
  useI18n,
} from '../index';

describe('diccionarios en/es', () => {
  it('tienen paridad exacta de claves', () => {
    expect(Object.keys(es).sort()).toEqual(Object.keys(en).sort());
  });

  it('no tienen valores vacíos', () => {
    for (const dictionary of [en, es]) {
      for (const value of Object.values(dictionary)) {
        expect(value.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('cubren los namespaces base', () => {
    const namespaces = [
      'app.',
      'sidebar.',
      'canvas.',
      'audit.',
      'settings.',
      'search.',
      'codeDrawer.',
      'summary.',
      'chat.',
      'wiki.',
      'sequence.',
      'common.',
    ];
    for (const dictionary of [en, es]) {
      const keys = Object.keys(dictionary);
      for (const namespace of namespaces) {
        expect(keys.some((key) => key.startsWith(namespace))).toBe(true);
      }
    }
  });
});

describe('translate / interpolación y fallback', () => {
  it('interpola parámetros simples {param}', () => {
    expect(translate('en', 'app.missingApiKey', { provider: 'Mistral' })).toBe(
      'Missing the Mistral API key — cached diagrams remain available.'
    );
    expect(translate('es', 'app.missingApiKey', { provider: 'Mistral' })).toContain(
      'Mistral'
    );
    expect(translate('en', 'chat.openFileAtLine', { path: 'src/a.ts', line: 42 })).toBe(
      'Open src/a.ts at line 42'
    );
  });

  it('deja intactos los parámetros ausentes', () => {
    expect(translate('en', 'app.missingApiKey')).toContain('{provider}');
  });

  it('si falta la clave en el locale, usa el texto en inglés', () => {
    const t = createTranslator('es', {
      es: { 'common.cancel': 'Cancelar' },
      en: { 'common.cancel': 'Cancel', 'app.title': 'ArchView' },
    } as never);
    expect(t('common.cancel')).toBe('Cancelar');
    expect(t('app.title')).toBe('ArchView');
  });

  it('si la clave no existe en ningún diccionario, devuelve la clave', () => {
    expect(translate('es', 'no.existe.esta.clave')).toBe('no.existe.esta.clave');
    expect(translate('en', 'no.existe.esta.clave', { x: 1 })).toBe(
      'no.existe.esta.clave'
    );
  });
});

describe('detectInitialLocale', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('usa el locale guardado en localStorage', () => {
    vi.stubGlobal('localStorage', { getItem: () => 'es' });
    vi.stubGlobal('navigator', { language: 'en-US' });
    expect(detectInitialLocale()).toBe('es');
  });

  it('usa navigator.language cuando no hay valor guardado', () => {
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal('navigator', { language: 'es-ES' });
    expect(detectInitialLocale()).toBe('es');
    vi.stubGlobal('navigator', { language: 'fr-FR' });
    expect(detectInitialLocale()).toBe('en');
  });

  it('ignora valores guardados inválidos y cae a navigator', () => {
    vi.stubGlobal('localStorage', { getItem: () => 'fr' });
    vi.stubGlobal('navigator', { language: 'es-AR' });
    expect(detectInitialLocale()).toBe('es');
  });

  it('tolera entornos sin localStorage ni navigator.language', () => {
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('navigator', {});
    expect(detectInitialLocale()).toBe('en');
  });
});

describe('I18nProvider + useI18n', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('expone locale, setLocale y t funcional', () => {
    vi.stubGlobal('localStorage', { getItem: () => 'es', setItem: vi.fn() });
    let captured: ReturnType<typeof useI18n> | null = null;
    function Probe() {
      captured = useI18n();
      return null;
    }
    renderToString(
      createElement(I18nProvider, null, createElement(Probe))
    );
    expect(captured).not.toBeNull();
    const hook = captured as unknown as ReturnType<typeof useI18n>;
    expect(hook.locale).toBe('es');
    expect(typeof hook.setLocale).toBe('function');
    expect(hook.t('common.cancel')).toBe('Cancelar');
    expect(hook.t('chat.openFileAtLine', { path: 'src/a.ts', line: 7 })).toBe(
      'Abrir src/a.ts en línea 7'
    );
  });

  it('respeta initialLocale por encima de la detección', () => {
    vi.stubGlobal('localStorage', { getItem: () => 'es' });
    let capturedLocale = '';
    function Probe() {
      capturedLocale = useI18n().locale;
      return null;
    }
    renderToString(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(Probe),
      })
    );
    expect(capturedLocale).toBe('en');
  });

  it('useI18n fuera del provider lanza un error claro', () => {
    function Probe() {
      useI18n();
      return null;
    }
    expect(() => renderToString(createElement(Probe))).toThrow(
      'useI18n must be used within an <I18nProvider>'
    );
  });
});
