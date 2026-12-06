// Lecture AI v5 — Sculpted 2.5D Vector Prop Library (36+ Illustrated Animated Props + CustomArt Renderer)
// Kurzgesagt × Apple Keynote layered depth (soft ground shadow + tonal gradient + specular bevel + gentle physics)

(function () {
  "use strict";

  function rr(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  function roleColors(pal, role) {
    const map = {
      burg: { main: pal.burg, soft: pal.burgSoft, deep: pal.burgDeep },
      teal: { main: pal.teal, soft: pal.tealSoft, deep: pal.tealDeep },
      indigo: { main: pal.indigo, soft: pal.indigoSoft, deep: pal.indigoDeep },
      amber: { main: pal.amber, soft: pal.amberSoft, deep: pal.amberDeep },
      risk: { main: pal.risk, soft: pal.riskSoft, deep: pal.riskDeep },
      good: { main: pal.teal, soft: pal.tealSoft, deep: pal.tealDeep },
      neutral: { main: pal.slate, soft: pal.well, deep: pal.ink },
      muted: { main: pal.muted, soft: pal.well, deep: pal.slate },
    };
    return map[role] || map.burg;
  }

  function resolveArtColor(pal, token) {
    const t = String(token || "none").toLowerCase();
    if (t === "none") return null;
    const map = {
      burg: pal.burg,
      burg_soft: pal.burgSoft,
      teal: pal.teal,
      teal_soft: pal.tealSoft,
      indigo: pal.indigo,
      indigo_soft: pal.indigoSoft,
      amber: pal.amber,
      amber_soft: pal.amberSoft,
      risk: pal.risk,
      risk_soft: pal.riskSoft,
      surface: pal.cardBg,
      soft: pal.well,
      ink: pal.ink,
      muted: pal.muted,
    };
    return map[t] || pal.teal;
  }

  function drawGroundShadow(ctx, y = 42, rx = 34, ry = 7, hc = false) {
    ctx.save();
    ctx.fillStyle = hc ? "rgba(255,255,255,0.08)" : "rgba(15, 35, 75, 0.10)";
    ctx.beginPath();
    ctx.ellipse(0, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawMedallionBack(ctx, c, pal, r = 44) {
    ctx.save();
    const g = ctx.createRadialGradient(-r * 0.25, -r * 0.3, 4, 0, 0, r);
    g.addColorStop(0, pal.hc ? "#1D1D24" : "#FFFFFF");
    g.addColorStop(1, c.soft);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = c.main;
    ctx.globalAlpha = pal.hc ? 0.55 : 0.22;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  function drawProp(ctx, propId, cx, cy, size, pal, role = "burg", t = 0, reduced = false) {
    const id = String(propId || "spark_idea").toLowerCase();
    const c = roleColors(pal, role);
    const pulse = reduced ? 0 : Math.sin(t * 2.4);
    const wave = reduced ? 0 : Math.sin(t * 3.1);
    const rot = reduced ? 0 : t * 0.55;
    const scale = Math.max(16, size) / 100;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(scale, scale);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    switch (id) {
      case "brain_neural": {
        drawGroundShadow(ctx, 42, 34, 7, pal.hc);
        drawMedallionBack(ctx, c, pal, 46);
        // Sculpted dual hemispheres
        const g = ctx.createLinearGradient(-30, -28, 30, 30);
        g.addColorStop(0, c.soft);
        g.addColorStop(1, pal.hc ? "#261922" : "#FFFFFF");
        ctx.fillStyle = g;
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 2.8;
        ctx.beginPath();
        ctx.arc(-13, -6, 18, Math.PI * 0.5, Math.PI * 1.9);
        ctx.arc(13, -6, 18, Math.PI * 1.1, Math.PI * 0.5);
        ctx.arc(11, 14, 14, -0.3, Math.PI * 0.85);
        ctx.arc(-11, 14, 14, Math.PI * 0.15, Math.PI * 1.3);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        // Synapse network inside
        const pts = [[-16, -12], [0, -18], [16, -10], [-14, 10], [0, 2], [14, 12]];
        ctx.strokeStyle = pal.teal;
        ctx.lineWidth = 1.8;
        ctx.globalAlpha = 0.72;
        [[0, 1], [1, 2], [0, 4], [2, 4], [3, 4], [4, 5], [1, 4]].forEach(([a, b]) => {
          ctx.beginPath();
          ctx.moveTo(pts[a][0], pts[a][1]);
          ctx.lineTo(pts[b][0], pts[b][1]);
          ctx.stroke();
        });
        ctx.globalAlpha = 1;
        pts.forEach(([px, py], i) => {
          const r = 3.5 + (i % 2 === 0 ? pulse * 0.9 : -pulse * 0.6);
          ctx.fillStyle = i % 2 === 0 ? c.main : pal.teal;
          ctx.beginPath();
          ctx.arc(px, py, Math.max(2.4, r), 0, Math.PI * 2);
          ctx.fill();
        });
        break;
      }

      case "building_isolated": {
        drawGroundShadow(ctx, 43, 42, 6, pal.hc);
        // Moving seismic ground line below
        const gx = reduced ? 0 : Math.sin(t * 4.2) * 5;
        ctx.strokeStyle = pal.amber;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(-44 + gx, 38);
        for (let x = -40; x <= 44; x += 8) {
          ctx.lineTo(x + gx, 38 + Math.sin((x + gx) * 0.35) * 3);
        }
        ctx.stroke();
        // Flexible teal elastomeric spring pads (absorb motion!)
        [-22, 0, 22].forEach((px) => {
          ctx.fillStyle = pal.teal;
          rr(ctx, px - 7, 25, 14, 10, 3);
          ctx.fill();
          ctx.strokeStyle = "#FFFFFF";
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(px - 5, 29); ctx.lineTo(px + 5, 29);
          ctx.moveTo(px - 5, 32); ctx.lineTo(px + 5, 32);
          ctx.stroke();
        });
        // Calm upright sculpted building (barely sways!)
        const sway = reduced ? 0 : Math.sin(t * 2) * 0.8;
        ctx.save();
        ctx.translate(sway, 0);
        const bg = ctx.createLinearGradient(-28, -38, 28, 24);
        bg.addColorStop(0, pal.hc ? "#1D2A29" : "#FFFFFF");
        bg.addColorStop(1, pal.tealSoft);
        ctx.fillStyle = bg;
        ctx.strokeStyle = pal.teal;
        ctx.lineWidth = 2.6;
        rr(ctx, -28, -36, 56, 60, 7);
        ctx.fill();
        ctx.stroke();
        // Crisp windows
        ctx.fillStyle = pal.teal;
        ctx.globalAlpha = 0.72;
        for (let r = 0; r < 3; r++) {
          for (let col = 0; col < 3; col++) {
            rr(ctx, -20 + col * 15, -27 + r * 15, 10, 9, 2);
            ctx.fill();
          }
        }
        ctx.globalAlpha = 1;
        // Shield badge top-right
        ctx.fillStyle = pal.teal;
        ctx.beginPath();
        ctx.arc(28, -32, 11, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#FFFFFF";
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(23, -32); ctx.lineTo(27, -28); ctx.lineTo(34, -36);
        ctx.stroke();
        ctx.restore();
        break;
      }

      case "building_cracked": {
        drawGroundShadow(ctx, 43, 40, 6, pal.hc);
        const tilt = reduced ? 0.06 : Math.sin(t * 7.5) * 0.065;
        ctx.strokeStyle = pal.risk;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(-44, 38); ctx.lineTo(-22, 34); ctx.lineTo(0, 41); ctx.lineTo(22, 33); ctx.lineTo(44, 38);
        ctx.stroke();
        ctx.save();
        ctx.translate(0, 34);
        ctx.rotate(tilt);
        const rg = ctx.createLinearGradient(-26, -68, 26, 0);
        rg.addColorStop(0, pal.hc ? "#2D161A" : "#FFFFFF");
        rg.addColorStop(1, pal.riskSoft);
        ctx.fillStyle = rg;
        ctx.strokeStyle = pal.risk;
        ctx.lineWidth = 2.6;
        rr(ctx, -26, -68, 52, 66, 6);
        ctx.fill();
        ctx.stroke();
        // Fracture crack lightning
        ctx.strokeStyle = pal.risk;
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(6, -60); ctx.lineTo(-4, -44); ctx.lineTo(8, -32); ctx.lineTo(-7, -14);
        ctx.stroke();
        ctx.restore();
        break;
      }

      case "microchip": {
        drawGroundShadow(ctx, 42, 34, 7, pal.hc);
        // Pins
        ctx.strokeStyle = pal.muted;
        ctx.lineWidth = 2.8;
        [-18, -6, 6, 18].forEach((p) => {
          ctx.beginPath(); ctx.moveTo(p, -38); ctx.lineTo(p, 38); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(-38, p); ctx.lineTo(38, p); ctx.stroke();
        });
        const cg = ctx.createLinearGradient(-28, -28, 28, 28);
        cg.addColorStop(0, c.main);
        cg.addColorStop(1, c.deep);
        ctx.fillStyle = cg;
        rr(ctx, -27, -27, 54, 54, 11);
        ctx.fill();
        ctx.strokeStyle = "#FFFFFF";
        ctx.globalAlpha = 0.35;
        ctx.lineWidth = 1.6;
        rr(ctx, -18, -18, 36, 36, 6);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.fillStyle = pal.amberSoft;
        ctx.beginPath();
        ctx.arc(0, 0, 8 + pulse * 1.4, 0, Math.PI * 2);
        ctx.fill();
        break;
      }

      case "token_blocks": {
        drawGroundShadow(ctx, 40, 38, 6, pal.hc);
        const cols = [pal.burg, pal.teal, pal.indigo, pal.amber];
        const coords = [[-26, -22], [4, -22], [-26, 8], [4, 8]];
        coords.forEach(([x, y], i) => {
          const dy = reduced ? 0 : Math.sin(t * 2.5 + i * 1.2) * 2.2;
          ctx.fillStyle = cols[i];
          rr(ctx, x, y + dy, 24, 24, 6);
          ctx.fill();
          ctx.fillStyle = "rgba(255,255,255,0.28)";
          rr(ctx, x + 3, y + dy + 3, 18, 6, 3);
          ctx.fill();
        });
        break;
      }

      case "database_rag": {
        drawGroundShadow(ctx, 42, 34, 7, pal.hc);
        for (let i = 2; i >= 0; i--) {
          const y = -20 + i * 18;
          ctx.fillStyle = i === 0 ? c.main : (pal.hc ? "#1D2430" : "#FFFFFF");
          ctx.strokeStyle = c.main;
          ctx.lineWidth = 2.4;
          rr(ctx, -30, y, 60, 18, 9);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = i === 0 ? "#FFFFFF" : pal.teal;
          ctx.beginPath();
          ctx.arc(-16, y + 9, 3, 0, Math.PI * 2);
          ctx.fill();
        }
        // Magnifier search badge
        ctx.fillStyle = pal.amber;
        ctx.beginPath();
        ctx.arc(24, 20, 13, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#FFFFFF";
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.arc(22, 18, 5, 0, Math.PI * 2);
        ctx.moveTo(26, 22); ctx.lineTo(30, 26);
        ctx.stroke();
        break;
      }

      case "shield_lock": {
        drawGroundShadow(ctx, 43, 30, 6, pal.hc);
        const sg = ctx.createLinearGradient(0, -38, 0, 38);
        sg.addColorStop(0, c.main);
        sg.addColorStop(1, c.deep);
        ctx.fillStyle = sg;
        ctx.beginPath();
        ctx.moveTo(0, -38);
        ctx.lineTo(32, -25);
        ctx.quadraticCurveTo(32, 14, 0, 38);
        ctx.quadraticCurveTo(-32, 14, -32, -25);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = "rgba(255,255,255,0.45)";
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.strokeStyle = "#FFFFFF";
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.moveTo(-12, 1); ctx.lineTo(-3, 11); ctx.lineTo(15, -10);
        ctx.stroke();
        break;
      }

      case "seismic_wave": {
        drawMedallionBack(ctx, c, pal, 44);
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 3.2;
        ctx.beginPath();
        for (let x = -34; x <= 34; x += 3) {
          const env = Math.cos((x / 34) * (Math.PI / 2));
          const y = Math.sin(x * 0.35 - (reduced ? 0 : t * 4.5)) * 22 * env;
          if (x === -34) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
        break;
      }

      case "prism_light": {
        drawGroundShadow(ctx, 40, 34, 6, pal.hc);
        // Incoming beam
        ctx.strokeStyle = pal.ink;
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(-44, 4); ctx.lineTo(-10, -2); ctx.stroke();
        // Spectrum beams out
        [pal.burg, pal.amber, pal.teal, pal.indigo].forEach((col, i) => {
          ctx.strokeStyle = col;
          ctx.lineWidth = 2.6;
          ctx.beginPath(); ctx.moveTo(10, -4 + i * 3); ctx.lineTo(44, -18 + i * 12); ctx.stroke();
        });
        // Glass prism triangle
        const pg = ctx.createLinearGradient(-22, -30, 24, 28);
        pg.addColorStop(0, pal.hc ? "#282834" : "#FFFFFF");
        pg.addColorStop(1, c.soft);
        ctx.fillStyle = pg;
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(0, -34); ctx.lineTo(30, 28); ctx.lineTo(-30, 28);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        break;
      }

      case "server_rack": {
        drawGroundShadow(ctx, 43, 30, 6, pal.hc);
        ctx.fillStyle = pal.hc ? "#1D1F28" : "#FFFFFF";
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 2.4;
        rr(ctx, -28, -36, 56, 72, 10);
        ctx.fill();
        ctx.stroke();
        [-22, -2, 18].forEach((y, i) => {
          ctx.fillStyle = c.soft;
          rr(ctx, -21, y, 42, 14, 5);
          ctx.fill();
          ctx.fillStyle = (i === Math.floor(t * 2) % 3 && !reduced) ? pal.amber : pal.teal;
          ctx.beginPath(); ctx.arc(-12, y + 7, 3, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = c.main;
          rr(ctx, -2, y + 5, 16, 4, 2);
          ctx.fill();
        });
        break;
      }

      case "network_globe": {
        drawGroundShadow(ctx, 42, 32, 6, pal.hc);
        drawMedallionBack(ctx, c, pal, 38);
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.ellipse(0, 0, 18, 36, 0, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); ctx.ellipse(0, 0, 36, 14, 0, 0, Math.PI * 2); ctx.stroke();
        [[-22, -16], [24, -12], [0, 22], [18, 16]].forEach(([x, y], i) => {
          ctx.fillStyle = i % 2 === 0 ? c.main : pal.teal;
          ctx.beginPath(); ctx.arc(x, y, 4.5 + pulse * 0.6, 0, Math.PI * 2); ctx.fill();
        });
        break;
      }

      case "dna_helix": {
        drawMedallionBack(ctx, c, pal, 44);
        for (let i = -30; i <= 30; i += 10) {
          const x1 = Math.sin(i * 0.1 + rot * 2) * 18;
          const x2 = -x1;
          ctx.strokeStyle = pal.amber;
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.moveTo(x1, i); ctx.lineTo(x2, i); ctx.stroke();
          ctx.fillStyle = c.main;
          ctx.beginPath(); ctx.arc(x1, i, 4, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = pal.teal;
          ctx.beginPath(); ctx.arc(x2, i, 4, 0, Math.PI * 2); ctx.fill();
        }
        break;
      }

      case "heart_organ": {
        drawGroundShadow(ctx, 42, 28, 6, pal.hc);
        const s = 1 + pulse * 0.04;
        ctx.scale(s, s);
        ctx.fillStyle = pal.burg;
        ctx.beginPath();
        ctx.moveTo(0, 30);
        ctx.bezierCurveTo(-40, 4, -38, -34, -14, -30);
        ctx.bezierCurveTo(-4, -28, 0, -18, 0, -14);
        ctx.bezierCurveTo(0, -18, 4, -28, 14, -30);
        ctx.bezierCurveTo(38, -34, 40, 4, 0, 30);
        ctx.fill();
        ctx.strokeStyle = "#FFFFFF";
        ctx.lineWidth = 2.8;
        ctx.beginPath();
        ctx.moveTo(-18, -2); ctx.lineTo(-8, -2); ctx.lineTo(-3, -12); ctx.lineTo(4, 10); ctx.lineTo(10, -2); ctx.lineTo(18, -2);
        ctx.stroke();
        break;
      }

      case "molecule":
      case "atom_orbit": {
        drawMedallionBack(ctx, c, pal, 44);
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 2;
        [0, Math.PI / 3, (2 * Math.PI) / 3].forEach((ang) => {
          ctx.save();
          ctx.rotate(ang + rot * 0.35);
          ctx.beginPath(); ctx.ellipse(0, 0, 34, 13, 0, 0, Math.PI * 2); ctx.stroke();
          ctx.fillStyle = pal.teal;
          ctx.beginPath(); ctx.arc(34, 0, 4.2, 0, Math.PI * 2); ctx.fill();
          ctx.restore();
        });
        ctx.fillStyle = c.main;
        ctx.beginPath(); ctx.arc(0, 0, 9.5 + pulse * 0.8, 0, Math.PI * 2); ctx.fill();
        break;
      }

      case "balance_gavel": {
        drawGroundShadow(ctx, 40, 36, 6, pal.hc);
        ctx.strokeStyle = c.deep;
        ctx.lineWidth = 3.2;
        ctx.beginPath(); ctx.moveTo(0, -28); ctx.lineTo(0, 32); ctx.moveTo(-22, 32); ctx.lineTo(22, 32); ctx.stroke();
        ctx.save();
        ctx.translate(0, -20);
        ctx.rotate(wave * 0.08);
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 3.2;
        ctx.beginPath(); ctx.moveTo(-32, 0); ctx.lineTo(32, 0); ctx.stroke();
        [-30, 30].forEach((px, i) => {
          ctx.fillStyle = i === 0 ? pal.amberSoft : pal.tealSoft;
          ctx.strokeStyle = i === 0 ? pal.amber : pal.teal;
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(px, 18, 12, 0, Math.PI); ctx.closePath(); ctx.fill(); ctx.stroke();
        });
        ctx.restore();
        break;
      }

      case "coin_stack": {
        drawGroundShadow(ctx, 41, 32, 6, pal.hc);
        for (let i = 3; i >= 0; i--) {
          const y = 24 - i * 13;
          ctx.fillStyle = i === 3 ? pal.amber : (i % 2 === 0 ? pal.amberSoft : c.soft);
          ctx.strokeStyle = pal.amber;
          ctx.lineWidth = 2.2;
          ctx.beginPath(); ctx.ellipse(0, y, 28, 10, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
        ctx.fillStyle = "#FFFFFF";
        ctx.font = "800 14px Inter, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("₸", 0, -10);
        break;
      }

      case "chart_growth": {
        drawGroundShadow(ctx, 42, 38, 6, pal.hc);
        const hs = [18, 30, 44, 60];
        const cols = [pal.well, pal.indigo, pal.teal, c.main];
        hs.forEach((h, i) => {
          ctx.fillStyle = cols[i];
          rr(ctx, -34 + i * 18, 34 - h, 13, h, 4);
          ctx.fill();
        });
        ctx.strokeStyle = pal.amber;
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(-32, 12); ctx.lineTo(-8, 0); ctx.lineTo(10, -14); ctx.lineTo(30, -32); ctx.stroke();
        break;
      }

      case "funnel_flow": {
        drawGroundShadow(ctx, 42, 24, 5, pal.hc);
        const fg = ctx.createLinearGradient(0, -34, 0, 34);
        fg.addColorStop(0, c.main);
        fg.addColorStop(1, pal.teal);
        ctx.fillStyle = fg;
        ctx.beginPath();
        ctx.moveTo(-34, -32); ctx.lineTo(34, -32); ctx.lineTo(10, 8); ctx.lineTo(10, 32); ctx.lineTo(-10, 26); ctx.lineTo(-10, 8);
        ctx.closePath();
        ctx.fill();
        break;
      }

      case "gear_system": {
        drawMedallionBack(ctx, c, pal, 44);
        const drawGear = (gx, gy, r, teeth, col, dir) => {
          ctx.save();
          ctx.translate(gx, gy);
          ctx.rotate(rot * dir);
          ctx.fillStyle = col;
          ctx.beginPath();
          for (let i = 0; i < teeth * 2; i++) {
            const ang = (i * Math.PI) / teeth;
            const rr2 = i % 2 === 0 ? r : r * 0.78;
            const px = Math.cos(ang) * rr2;
            const py = Math.sin(ang) * rr2;
            if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
          }
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = pal.hc ? "#16161C" : "#FFFFFF";
          ctx.beginPath(); ctx.arc(0, 0, r * 0.36, 0, Math.PI * 2); ctx.fill();
          ctx.restore();
        };
        drawGear(-10, -8, 22, 8, c.main, 1);
        drawGear(18, 16, 15, 7, pal.teal, -1.2);
        break;
      }

      case "rocket_orbit": {
        drawMedallionBack(ctx, c, pal, 44);
        ctx.save();
        ctx.rotate(-0.65);
        ctx.fillStyle = c.main;
        ctx.beginPath();
        ctx.moveTo(0, -32); ctx.quadraticCurveTo(18, -8, 14, 20); ctx.lineTo(-14, 20); ctx.quadraticCurveTo(-18, -8, 0, -32);
        ctx.fill();
        ctx.fillStyle = pal.amber;
        ctx.beginPath(); ctx.moveTo(-7, 22); ctx.lineTo(0, 34 + pulse * 3); ctx.lineTo(7, 22); ctx.fill();
        ctx.fillStyle = "#FFFFFF";
        ctx.beginPath(); ctx.arc(0, -4, 6, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
        break;
      }

      case "book_knowledge":
      case "document_page": {
        drawGroundShadow(ctx, 42, 32, 6, pal.hc);
        ctx.fillStyle = pal.hc ? "#1D1F28" : "#FFFFFF";
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 2.4;
        rr(ctx, -28, -34, 56, 68, 9);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = c.main;
        rr(ctx, -18, -22, 26, 7, 3);
        ctx.fill();
        ctx.fillStyle = pal.muted;
        ctx.globalAlpha = 0.45;
        [-6, 6, 18].forEach((y, i) => { rr(ctx, -18, y, 36 - i * 6, 5, 2.5); ctx.fill(); });
        ctx.globalAlpha = 1;
        break;
      }

      case "compass_target": {
        drawMedallionBack(ctx, c, pal, 42);
        [30, 19, 8].forEach((r, i) => {
          ctx.fillStyle = i % 2 === 0 ? c.soft : c.main;
          ctx.strokeStyle = c.main;
          ctx.lineWidth = 2.2;
          ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        });
        break;
      }

      case "magnifying_glass": {
        drawMedallionBack(ctx, c, pal, 42);
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 5;
        ctx.beginPath(); ctx.moveTo(10, 10); ctx.lineTo(28, 28); ctx.stroke();
        ctx.fillStyle = pal.hc ? "#1E2230" : "#FFFFFF";
        ctx.lineWidth = 3.5;
        ctx.beginPath(); ctx.arc(-6, -6, 20, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        break;
      }

      case "warning_alert": {
        drawGroundShadow(ctx, 40, 32, 6, pal.hc);
        ctx.fillStyle = pal.risk;
        ctx.beginPath();
        ctx.moveTo(0, -34); ctx.lineTo(34, 30); ctx.lineTo(-34, 30);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = "#FFFFFF";
        rr(ctx, -3.5, -14, 7, 24, 3.5); ctx.fill();
        ctx.beginPath(); ctx.arc(0, 19, 4.2, 0, Math.PI * 2); ctx.fill();
        break;
      }

      case "clock_cycle": {
        drawMedallionBack(ctx, c, pal, 42);
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.arc(0, 0, 28, -0.4, Math.PI * 1.65); ctx.stroke();
        ctx.lineWidth = 3.2;
        ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, -16); ctx.moveTo(0, 0); ctx.lineTo(12, 6); ctx.stroke();
        break;
      }

      case "layers_stack": {
        drawGroundShadow(ctx, 43, 36, 6, pal.hc);
        const cols = [pal.indigo, pal.teal, c.main];
        [18, 0, -18].forEach((y, i) => {
          ctx.fillStyle = cols[i];
          ctx.beginPath();
          ctx.moveTo(0, y - 14); ctx.lineTo(34, y); ctx.lineTo(0, y + 14); ctx.lineTo(-34, y);
          ctx.closePath();
          ctx.fill();
          ctx.strokeStyle = "rgba(255,255,255,0.5)";
          ctx.lineWidth = 1.6;
          ctx.stroke();
        });
        break;
      }

      case "factory_pipeline":
      case "bridge_truss": {
        drawGroundShadow(ctx, 40, 40, 6, pal.hc);
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(-38, 18); ctx.lineTo(38, 18);
        ctx.moveTo(-34, 18); ctx.lineTo(-17, -16); ctx.lineTo(0, 18); ctx.lineTo(17, -16); ctx.lineTo(34, 18);
        ctx.moveTo(-17, -16); ctx.lineTo(17, -16);
        ctx.stroke();
        [-34, -17, 0, 17, 34].forEach((x, i) => {
          ctx.fillStyle = i % 2 === 0 ? pal.teal : c.main;
          ctx.beginPath(); ctx.arc(x, i % 2 === 0 ? 18 : -16, 4.5, 0, Math.PI * 2); ctx.fill();
        });
        break;
      }

      case "leaf_eco": {
        drawMedallionBack(ctx, roleColors(pal, "teal"), pal, 42);
        ctx.fillStyle = pal.teal;
        ctx.beginPath();
        ctx.moveTo(-22, 24); ctx.quadraticCurveTo(-28, -22, 24, -26); ctx.quadraticCurveTo(26, 22, -22, 24);
        ctx.fill();
        ctx.strokeStyle = "#FFFFFF";
        ctx.lineWidth = 2.4;
        ctx.beginPath(); ctx.moveTo(-18, 20); ctx.lineTo(14, -14); ctx.stroke();
        break;
      }

      case "microphone_wave": {
        drawMedallionBack(ctx, c, pal, 42);
        ctx.fillStyle = c.main;
        rr(ctx, -10, -24, 20, 32, 10); ctx.fill();
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.arc(0, -2, 18, 0.15, Math.PI - 0.15); ctx.moveTo(0, 16); ctx.lineTo(0, 28); ctx.moveTo(-12, 28); ctx.lineTo(12, 28); ctx.stroke();
        break;
      }

      case "eye_vision": {
        drawMedallionBack(ctx, c, pal, 42);
        ctx.fillStyle = pal.hc ? "#1D1F28" : "#FFFFFF";
        ctx.strokeStyle = c.main;
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(-34, 0); ctx.quadraticCurveTo(0, -26, 34, 0); ctx.quadraticCurveTo(0, 26, -34, 0); ctx.fill(); ctx.stroke();
        ctx.fillStyle = pal.teal;
        ctx.beginPath(); ctx.arc(0, 0, 12, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#FFFFFF";
        ctx.beginPath(); ctx.arc(-4, -4, 3.5, 0, Math.PI * 2); ctx.fill();
        break;
      }

      case "key_access": {
        drawMedallionBack(ctx, c, pal, 42);
        ctx.strokeStyle = pal.amber;
        ctx.lineWidth = 4.5;
        ctx.beginPath(); ctx.arc(-14, 0, 12, 0, Math.PI * 2); ctx.moveTo(-2, 0); ctx.lineTo(28, 0); ctx.moveTo(18, 0); ctx.lineTo(18, 10); ctx.moveTo(26, 0); ctx.lineTo(26, 8); ctx.stroke();
        break;
      }

      case "cloud_compute": {
        drawGroundShadow(ctx, 38, 36, 6, pal.hc);
        ctx.fillStyle = pal.hc ? "#1F2330" : "#FFFFFF";
        ctx.strokeStyle = pal.indigo;
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.arc(-16, 4, 16, Math.PI * 0.5, Math.PI * 1.5);
        ctx.arc(-2, -10, 18, Math.PI, 0);
        ctx.arc(18, 2, 16, -Math.PI * 0.5, Math.PI * 0.5);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        break;
      }

      default: {
        // spark_idea — radiant 4-point editorial spark
        drawMedallionBack(ctx, c, pal, 44);
        const s = 1 + pulse * 0.06;
        ctx.scale(s, s);
        const sg = ctx.createLinearGradient(-22, -26, 22, 26);
        sg.addColorStop(0, c.main);
        sg.addColorStop(1, pal.amber);
        ctx.fillStyle = sg;
        ctx.beginPath();
        ctx.moveTo(0, -30);
        ctx.quadraticCurveTo(4, -4, 30, 0);
        ctx.quadraticCurveTo(4, 4, 0, 30);
        ctx.quadraticCurveTo(-4, 4, -30, 0);
        ctx.quadraticCurveTo(-4, -4, 0, -30);
        ctx.closePath();
        ctx.fill();
        break;
      }
    }

    ctx.restore();
  }

  function drawCustomArt(ctx, customArt, cx, cy, size, pal) {
    if (!customArt || !Array.isArray(customArt.paths) || !customArt.paths.length || typeof Path2D === "undefined") {
      return false;
    }
    ctx.save();
    ctx.translate(cx - size / 2, cy - size / 2);
    const scale = size / 200;
    ctx.scale(scale, scale);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const item of customArt.paths) {
      if (!item || !item.d) continue;
      try {
        const p2d = new Path2D(item.d);
        const fillCol = resolveArtColor(pal, item.fill);
        const strokeCol = resolveArtColor(pal, item.stroke);
        if (fillCol) {
          ctx.fillStyle = fillCol;
          ctx.fill(p2d);
        }
        if (strokeCol) {
          ctx.strokeStyle = strokeCol;
          ctx.lineWidth = Number(item.strokeWidth || 2.5);
          ctx.stroke(p2d);
        }
      } catch (_) {}
    }
    ctx.restore();
    return true;
  }

  window.LecturePropLibrary = { drawProp, drawCustomArt };
})();
