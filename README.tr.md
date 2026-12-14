<div align="center">
  <img src="apps/desktop/public/logo.svg" alt="AtrisAgent" width="112" height="112" />
  <h1>AtrisAgent</h1>
  <p><strong>Denetimli AI ajanları için local-first, mission odaklı masaüstü çalışma alanı.</strong></p>
  <p>Planla · orkestre et · izole et · incele · uygula</p>
  <p>
    <a href="README.md">English</a> ·
    <a href="README.tr.md"><strong>Türkçe</strong></a> ·
    <a href="https://agent.atrishub.com">Website</a> ·
    <a href="https://atrishub.com">AtrisHub</a>
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-5D7DF2.svg" alt="Apache License 2.0" /></a>
    <img src="https://img.shields.io/badge/status-Developer%20Preview%200.2.0-A9B8D0.svg" alt="Developer Preview 0.2.0" />
    <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Tauri%202-0078D4.svg" alt="Windows | Tauri 2" />
    <a href="apps/mobile/README.md"><img src="https://img.shields.io/badge/mobile-iOS%20%26%20Android%20Companion-34A853.svg" alt="Mobile Companion" /></a>
    <img src="https://img.shields.io/badge/i18n-EN%20%7C%20TR-7C5CFF.svg" alt="EN | TR" />
  </p>
  <br />
  <img src=".github/assets/screenshots/desktop-workspace-dark.png" alt="Canlı DAG ve Kapsamlı Sohbet ile AtrisAgent Orchestrator Bölünmüş Görünümü" width="100%" />
</div>

## AtrisAgent nedir?

AtrisAgent; **Codex CLI**, **Claude Code**, **Antigravity CLI** ve **OpenCode** gibi resmî AI coding CLI araçlarını, **OpenAI uyumlu yerel ve özel API uç noktalarıyla** (Ollama, LM Studio, vLLM, SGLang, OpenRouter, OpenAI, DeepSeek, Groq) birlikte kendi makinenizde koordine eden açık kaynaklı, local-first bir masaüstü geliştirme çalışma alanıdır.

Birbirinden kopuk terminal sekmelerini tek tek yönetmek yerine, AtrisAgent size üç entegre çalışma akışı sunar:
1. **Orchestrator V4** — hedefinizi izole Git worktree veya yönetilen mirror'lar, `TaskBrief` yazma-kapsamı korumaları, `Candidate` modu, Kalite ve Birleştirme Kapıları (Quality & Merge Gates) ile deterministik uygulama/geri alma destekli canlı bir delegasyon DAG'ına dönüştürür.
2. **Manuel Cross-CLI Swarm** — farklı CLI'lar ve yerel modeller arasında yan yana ajan oturumları çalıştırın; `@` etiketleme ve `/` komut yönlendirmesi, anlık canlı yönlendirme (steering) ve `@coordinator` swarm özetleriyle ekibi koordine edin.
3. **Yaşayan Planlama Çalışma Alanı (Living Planning)** — yapılandırılmış Panolar (Board), Markdown Belgeleri ve Araştırma Dosyaları oluşturun; `.history/` anlık görüntü kurtarma, `atris_workspace` MCP araçları, AtrisHub üzerinden e-posta tabanlı özel plan paylaşımı ve tek tıkla **"Planı işe koy"** aktarımıyla doğrudan yürütmeye geçin.

AtrisAgent bir model sağlayıcısı **değildir**. Halihazırda sahip olduğunuz araçlar ve hesaplar üzerinde çalışan yerel bir orkestrasyon, izolasyon ve insan denetimi katmanıdır.

> **Developer Preview 0.2.0:** Windows MSI/NSIS paketleme ve yerel runtime sidecar akışı uygulanmıştır. Installer imzalama, updater anahtarının sonlandırılması, temiz makine kabul testleri ve tam production release otomasyonu halen devam etmektedir. Desteklenen AI CLI'ları ayrıca kurulmalı ve kendi resmî yetkilendirme akışlarıyla doğrulanmalıdır.

---

## Görsel Tur

<table>
  <tr>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/desktop-workspace-dark.png">
        <img src=".github/assets/screenshots/desktop-workspace-dark.png" alt="Orchestrator Bölünmüş Görünüm" />
      </a>
      <br />
      <strong>Orchestrator Bölünmüş Görünüm</strong><br />
      <sub>Canlı şematik DAG, düğüme özel sohbet denetçisi ve çoklu CLI durum çubuğu.</sub>
    </td>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/orchestrator-graph.png">
        <img src=".github/assets/screenshots/orchestrator-graph.png" alt="Orchestrator V4 Canvas DAG" />
      </a>
      <br />
      <strong>Orchestrator V4 Canvas DAG</strong><br />
      <sub><code>Chat / Split / Canvas</code> düzenleriyle <code>DAG</code>, <code>Timeline</code> ve <code>Pipeline</code> görünümleri arasında geçiş yapın.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/manual-swarm.png">
        <img src=".github/assets/screenshots/manual-swarm.png" alt="Manuel Cross-CLI Çalışma Alanı" />
      </a>
      <br />
      <strong>Manuel Cross-CLI Çalışma Alanı</strong><br />
      <sub>Oturumları 6 farklı sağlayıcıya yönlendirin; her ajan için model ve akıl yürütme seviyesi seçin.</sub>
    </td>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/planning-board.png">
        <img src=".github/assets/screenshots/planning-board.png" alt="Yaşayan Planlama Çalışma Alanı" />
      </a>
      <br />
      <strong>Yaşayan Planlama Çalışma Alanı</strong><br />
      <sub>Yapılandırılmış Pano, Belge, Araştırma Dosyaları, <code>.history/</code> kurtarma ve tek tıkla aktarım.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/runtimes-accounts.png">
        <img src=".github/assets/screenshots/runtimes-accounts.png" alt="Runtime'lar ve Hesaplar" />
      </a>
      <br />
      <strong>Runtime'lar ve Hesaplar</strong><br />
      <sub>Codex, Claude Code, Antigravity, OpenCode ve Yerel LLM / Özel API uç noktalarını yönetin.</sub>
    </td>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/workspace-overview-light.png">
        <img src=".github/assets/screenshots/workspace-overview-light.png" alt="Açık Tema Çalışma Alanı Özeti" />
      </a>
      <br />
      <strong>Açık Tema Çalışma Alanı Özeti</strong><br />
      <sub>Manuel, Orchestrator ve Planlama akışlarında renk paleti seçenekleriyle tam Koyu ve Açık tema desteği.</sub>
    </td>
  </tr>
</table>

---

## Temel Çalışma Akışları ve Yetenekler

### 1. Orchestrator V4 ve Canlı Grafik Arayüzü
- **Dinamik delegasyon DAG'ı** — `OrchestratorV3` ve `control-plane-router`; uzman roller (`Orchestrator`, `Builder`, `Reviewer`, `Researcher`, `QA`) arasında `agent_spawn`, `agent_send_message`, `agent_steer`, `agent_list_models` ve `agent_get_context` çağrılarını koordine eder.
- **Canlı görselleştirme** — yürütmeyi `DAG`, `Timeline` (`swimlane`) veya `Pipeline` görünümlerinde, `Chat`, `Split` ve `Canvas` yerleşim ön ayarlarıyla ve düğüme özel sohbet denetçisiyle izleyin.
- **TaskBrief ve yazma-kapsamı korumaları** — `TaskBriefCompiler` ve `TaskBriefValidator`; `allowedPaths`, `nonGoals` ve `acceptanceCriteria` sınırlarını zorunlu kılar, çalışanlar başlamadan önce `raw_prompt_clone` ve `overlapping_write_scope` çakışmalarını engeller.
- **İzolasyon, Candidate modu ve Merge Kapıları** — Builder görevlerini checkpoint'li izole Git worktree'lerde veya Git olmayan projeler için yönetilen mirror'larda çalıştırın. **Candidate modu** ile iki izole çözümü kıyaslayın, Kalite ve Birleştirme Kapılarından geçirin; birleştirme öncesi checkpoint, çakışmada `git merge --abort` koruması ve geri alma (rollback) ile deterministik olarak uygulayın.

### 2. Manuel Cross-CLI Swarm
- **Cross-CLI koordinasyonu** — tek çalışma alanında farklı CLI'lar ve yerel LLM'ler üzerinde yan yana çalışan ajan oturumları başlatın.
- **`@` etiketleme ve `/` komut yönlendirmesi** — mesaj yazma alanından doğrudan belirli ajanları veya entegrasyonları hedefleyin.
- **Canlı acil yönlendirme ve kuyruklar** — takip mesajlarını `auto | queue | steer` modlarıyla iletin, kuyruktaki mesajları inceleyin ve OpenCode oturumları için canlı otomatik onayı (auto-approve) açıp kapatın.
- **Swarm özetleri ve okuma onayları** — ajanlar `@coordinator` hedefine `[done]`, `[failed]`, `[question]` ve `[approval_declined]` güncellemeleri gönderir; paylaşılan bağlam için iptal edilebilir oturum okuma onayları kullanılır.

### 3. Yaşayan Planlama Çalışma Alanı (Living Planning)
- **Pano, Belge ve Dosyalar** — projeleri durum takipli pano bölümleri, Markdown belgeleri ve ekli araştırma dosyaları olarak düzenleyin.
- **Anlık görüntü kurtarma ve izolasyon** — otomatik `.history/` anlık görüntüleri, fark (diff) inceleme, onarım araçları ve bozuk düğüm (corrupt-node) izolasyonu planları güvende tutar.
- **Planlama MCP'si (`atris_workspace`)** — ajanlar `workspace_get_rules`, `plan_read`, `plan_patch`, `board_read`, `board_edit`, `plan_history_list` ve `plan_repair` araçlarıyla plan ve panoları güvenle okur ve günceller.
- **Plan paylaşımı ve yürütmeye aktarım** — planları AtrisHub üzerinden e-posta ile özel olarak paylaşın (`Benimle paylaşılanlar` kütüphanesi, birleştirilmiş güncellemeler, yaşayan yürütme geçmişi) ve tek tıkla **"Planı işe koy"** diyerek Manuel veya Orchestrator akışına aktarın.

### 4. Harici MCP Köprüsü (External MCP Bridge)
- **Harici AI istemcilerini bağlayın** — Manuel Sohbet, Planlama veya Orchestrator oturumlarını yerel kimlik doğrulamalı MCP uç noktası veya isteğe bağlı geçici **Cloudflare Quick Tunnel** üzerinden dış istemcilere açın.
- **Açık güven kontrolleri** — PKCE akışı, masaüstü onay istemleri, kapsamlı izinler (`read | edit | build | delegate`), iptal edilebilir oturum okuma izinleri ve yapılandırılmış `session_list` / `session_tools` / `session_call` / `worker_next` / `worker_complete` uç noktaları.

### 5. Mobil Yardımcı Uygulama ve Uçtan Uca Şifreli Relay
- **Tauri 2 iOS ve Android uygulaması** — `HKDF-SHA256` ve `AES-256-GCM` uçtan uca şifreleme kullanan kör WSS relay üzerinden QR kod veya eşleştirme kodu ile masaüstünüze bağlanın.
- **Uzaktan denetim** — canlı çalışma alanı etkinliğini izleyin; Manuel, Orchestrator Mission veya Planlama konuşmaları oluşturun; Planlama panolarını, Mission grafiklerini, Swarm ve Değişiklik sayfalarını inceleyin. Ayrıntılar için [`apps/mobile/README.md`](apps/mobile/README.md) ve [`services/mobile-relay/README.md`](services/mobile-relay/README.md) dosyalarına bakın.

### 6. Masaüstü Zanaatkârlığı ve Yerelleştirme
- **Tam EN / TR yerelleştirme** — ayarlar, sohbet, manuel swarm, orchestrator ve planlama ekranlarında eksiksiz İngilizce ve Türkçe arayüz.
- **Temalar, Global Inbox ve Developer Mode** — renk paleti seçenekli Koyu/Açık temalar, çalışma alanları arası **Global Inbox**, ham runtime/event akışları için **Developer Mode** konsolu, yerel **Mermaid** diyagram çizimi ve çoklu webview destekli **`LinkBrowser`**.

---

## Desteklenen Runtime'lar ve Yerel LLM'ler

| Runtime | Entegrasyon | Yetkilendirme | Model Keşfi |
| --- | --- | --- | --- |
| **Codex CLI** | App Server RPC + `codex exec --json` | Resmî `codex login` | Canlı App Server `model/list` |
| **Claude Code** | Headless `--output-format stream-json` | Resmî `claude auth` | CLI / model-alias yetenek taraması |
| **Antigravity CLI** | `agy` CLI headless yapılandırılmış akış | OS keyring / resmî tarayıcı girişi | Canlı `agy models` taraması ve dokümante fallback |
| **OpenCode (v2)** | Yerel HTTP sunucusu + SSE | `/provider/auth` ve `/auth/:id` | Hesap kapsamlı `/config/providers` ve `/models` |
| **Yerel ve Özel API** | OpenAI uyumlu HTTP adapterı (9 ön ayar: `Ollama`, `LM Studio`, `vLLM`, `SGLang`, `OpenRouter`, `OpenAI`, `DeepSeek`, `Groq`, `Custom`) | `local_endpoint` veya `api_key` | `GET <endpoint>/models` + Ollama `/api/tags` fallback |

Bir model mevcut değilse veya bağlı hesabın o modele erişimi yoksa ilgili rota çalıştırılabilir kabul edilmez.

---

## Mimari ve Güvenlik

```mermaid
flowchart LR
    U["Geliştirici (Masaüstü)"] --> D["AtrisAgent Desktop (Tauri 2 + React 19)"]
    M["Mobil Yardımcı (iOS / Android)"] <-->|"Uçtan Uca Şifreli (HKDF-SHA256 + AES-256-GCM)"| R["Kör WSS Mobil Relay"]
    R <--> D
    D -->|"127.0.0.1 + X-Atris-Runtime-Token"| G["Yerel API Gateway (Express + WS + SSE)"]
    G --> O["Orchestrator V4 ve Runtime Host"]
    O --> W["Git Worktree'ler / Yönetilen Mirror'lar ve Checkpoint'ler"]
    O --> C["Codex · Claude · Antigravity · OpenCode · Yerel LLM'ler"]
    E["Harici MCP İstemcileri (Yerel / Quick Tunnel)"] -->|"PKCE + Kapsamlı İzinler"| G
    G --> H["AtrisHub (Giriş, Entitlement ve Özel Plan Paylaşımı)"]
```

### Local-First ve Güvenlik Sınırları
- **Loopback izolasyonu** — yerel gateway yalnızca `127.0.0.1` adresine bağlanır. Paketlenmiş sidecar süreçleri, query parametresi yerine yalnızca `X-Atris-Runtime-Token` başlığını kabul eder ve SHA-256 + `timingSafeEqual` ile doğrular.
- **İşletim sistemi düzeyinde kimlik koruması** — hatırlanan AtrisHub oturumları `localStorage` yerine **Windows DPAPI** veya yerel OS keyring (`session:atris-token` ve `session:mobile-host-v1`) içinde saklanır.
- **CLI'a devredilen sağlayıcı yetkilendirmesi** — sağlayıcı API anahtarları ve refresh token'lar AtrisHub'a gönderilmez; başlatılan CLI ortamlarından `ATRIS_*` token'ları temizlenir.
- **Çift katmanlı gizli bilgi maskeleme** — hem `LocalEventBus` (mutasyon yapmayan klon) hem de `api-gateway`, loglar veya SQLite kayıtları kalıcı hale gelmeden önce doğrusal zamanlı redaction uygular.
- **En az yetkili politika motoru** — `ActionBroker` ve `PolicyEngine`, seçilen runtime'dan bağımsız olarak `realpathSync.native` yol sınırlamasını uygular ve shell zincirleme/alt-kabuk kullanımını engeller.

Güvenlik açıklarını [SECURITY.md](SECURITY.md) dosyasındaki özel bildirim süreciyle iletin.

---

## Başlangıç

### Gereksinimler
- **Node.js 22 LTS** (`.nvmrc` sürümü `22` olarak sabitler; `better-sqlite3` ABI'ı Node 22 ile eşleşmelidir ve Node 26 üzerinde derlenemez)
- **npm 10+**
- **Rust** stable toolchain (`edition 2021`)
- **Git 2.40+**
- **Windows:** WebView2 ve Microsoft C++ Build Tools (MSVC)
- Desteklenen runtime'lardan en az biri: Codex CLI, Claude Code, Antigravity CLI, OpenCode veya OpenAI uyumlu bir yerel/API uç noktası (ör. Ollama)

### Kurulum ve Çalıştırma

```bash
git clone https://github.com/merteren97/AtrisAgent.git
cd AtrisAgent
npm ci
```

Kurulumdan sonra Node sürümünü değiştirdiyseniz yerel SQLite eklentisini Node 22 altında yeniden derleyin:

```bash
npm rebuild better-sqlite3
```

İsteğe bağlı yerel yapılandırma (gerçek kimlik bilgilerini asla commit etmeyin):

```bash
cp .env.example .env        # PowerShell: Copy-Item .env.example .env
```

Araç zincirini doğrulayın ve masaüstü uygulamasını başlatın:

```bash
npm run preflight           # Node 22, better-sqlite3 ABI, Git, Cargo ve CLI kontrolleri
npm run tauri:dev           # Yerel API Gateway + Vite (1420) + Tauri Masaüstü
```

Tauri kabuğu olmadan yalnızca web arayüzü ve yerel gateway'i çalıştırmak için:

```bash
npm run dev:all
```

---

## Kullanışlı Komutlar

```bash
npm run preflight            # Makine, CLI ve toolchain kontrolleri
npm run tauri:dev            # Yerel gateway + Vite + Tauri masaüstü
npm run dev:all              # Tauri olmadan gateway (3001) + Vite
npm run typecheck            # Workspace TypeScript kontrolleri (tsc -b + desktop)
npm test                     # Workspace test paketleri (--if-present)
npm run check                # Typecheck + testler + masaüstü build
npm run build:landing        # Statik landing ve public-server build'i
npm run tauri:build:windows  # Windows NSIS/MSI paketlerini oluşturur
npm run clean                # dist/, *.tsbuildinfo ve eski üretilmiş dosyaları temizler
```

Mobil ve relay kurulumu, testler ve imzalama akışları için [`apps/mobile/README.md`](apps/mobile/README.md) ve [`services/mobile-relay/README.md`](services/mobile-relay/README.md) dosyalarına bakın.

---

## Monorepo Haritası (17 Workspace)

| Workspace | Paket | Sorumluluk |
| --- | --- | --- |
| `apps/desktop` | `@atris-agent-code/desktop` | React 19 + Vite 6 + Tailwind v4 + Zustand 5 arayüzü ve Tauri 2 Rust kabuğu |
| `apps/mobile` | `@atris-agent-code/mobile` | Tauri 2 Mobil yardımcı (iOS & Android) + Playwright E2E |
| `apps/landing` | `@atris-agent-code/landing` | Next.js 16 statik export ürün ve indirme sitesi |
| `packages/event-schema` | `@atris-agent-code/event-schema` | Kanonik `AgentEvent` birleşim sözleşmeleri |
| `packages/domain` | `@atris-agent-code/domain` | Domain tipleri, rota/profil/politika normalleştiricileri, `RuntimeAdapter` |
| `packages/event-bus` | `@atris-agent-code/event-bus` | `LocalEventBus`, `BoundedEventQueue`, gizli bilgi maskeleme, runtime köprüleri |
| `packages/database` | `@atris-agent-code/database` | Drizzle SQLite şeması, migrasyonlar ve proje belleği şeması |
| `packages/remote` | `@atris-agent-code/remote` | Mobil için uçtan uca şifreli WS RPC (`HKDF-SHA256` + `AES-256-GCM`) |
| `services/api-gateway` | `@atris-agent-code/api-gateway` | Loopback Express + WS + SSE gateway, MCP köprüsü, AtrisHub proxy |
| `services/orchestration-core` | `@atris-agent-code/orchestration-core` | `OrchestratorV3`, DAG onarımı, işçi havuzu, kalite/aday kapıları, bellek |
| `services/runtime-host` | `@atris-agent-code/runtime-host` | `RuntimeHostV3`, CLI ve OpenAI uyumlu adapterlar, model katalogları |
| `services/workspace-manager` | `@atris-agent-code/workspace-manager` | SQLite CRUD, Git worktree / yönetilen mirror'lar, `CheckpointManager` |
| `services/merge-coordinator` | `@atris-agent-code/merge-coordinator` | Deterministik uygulama, birleştirme öncesi checkpoint, çakışmada iptal, geri alma |
| `services/policy-engine` | `@atris-agent-code/policy-engine` | Güven profilleri (`ask`/`review`/`auto`), `ActionBroker`, yol/komut korumaları |
| `services/coordination-mcp` | `@atris-agent-code/coordination-mcp` | Ajan ağacı/kapasite/posta kutuları, `ResourceLeaseManager`, kontrol düzlemi köprüsü |
| `services/mobile-relay` | `@atris-agent-code/mobile-relay` | Kör WSS relay (`127.0.0.1:3015`, `/remote/v1/ws`) |
| `services/public-server` | `@atris-agent-code/public-server` | `apps/landing` statik çıktısını ve doğrulanmış GitHub release proxy'sini sunar |

---

## Dokümantasyon

- [Güvenlik Politikası](SECURITY.md)
- [Katkıda Bulunma Rehberi](CONTRIBUTING.md)
- [Değişiklik Günlüğü](CHANGELOG.md)
- [Mobil Yardımcı Rehberi](apps/mobile/README.md)
- [Mobil Relay Rehberi](services/mobile-relay/README.md)

---

## Katkıda Bulunma ve Lisans

Issue ve odaklı pull request'ler memnuniyetle karşılanır. Değişiklikleri kapsamlı fakat kontrollü tutun; local-first ve approval-first sınırlarını koruyun; runtime yürütme, kimlik doğrulama, çalışma alanı izolasyonu, uygulama/geri alma davranışı veya sürüm yönetimi değişimlerinde regresyon testleri ekleyin. Ayrıntılar için [CONTRIBUTING.md](CONTRIBUTING.md) dosyasına bakın.

AtrisAgent, **Apache License 2.0** altında lisanslanan açık kaynaklı bir yazılımdır. Tam lisans metni için [`LICENSE`](LICENSE) dosyasına bakın. Apache License kaynak kodunu kapsar; AtrisAgent, AtrisHub veya diğer Atris adları, logoları ve marka kimlikleri üzerinde ticari marka hakkı sağlamaz.
