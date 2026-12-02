"""Compara los modelos de la cadena: latencia, % de respuestas validas y tokens.
Uso: python benchmark_modelos.py [N_repeticiones]     (necesita al menos una API key)
Para costo-beneficio, llena PRECIOS (USD por 1M de tokens) mirando la pagina de precios de cada proveedor."""
import json, statistics as st, sys, time
import agente as A

PRECIOS = {"gemini": None, "groq": None, "deepseek": None, "openrouter": None}  # (entrada, salida) USD/1M

fichas = json.load(open("fichas_ejemplo.json", encoding="utf-8"))
n = int(sys.argv[1]) if len(sys.argv) > 1 else 3
print(f"{'modelo':<44}{'ok':>6}{'p50 ms':>9}{'max ms':>9}{'tokens/llamada':>16}")
for p in A.construir_cadena():
    if not p.api_key:
        print(f"{p.nombre+':'+p.modelo:<44} sin API key"); continue
    ms, ok, tok, total = [], 0, [], 0
    for f in fichas * n:
        total += 1; t = time.perf_counter()
        try:
            _, uso = A.llamar_proveedor(p, A.construir_mensajes(A.ficha_para_llm(f)))
            ok += 1; tok.append(uso.get("total_tokens", 0)); ms.append((time.perf_counter() - t) * 1000)
        except Exception as e:
            print("   fallo:", type(e).__name__, str(e)[:80])
    if ms:
        print(f"{p.nombre+':'+p.modelo:<44}{ok}/{total:<3}{st.median(ms):>9.0f}{max(ms):>9.0f}{st.mean(tok):>16.0f}")
