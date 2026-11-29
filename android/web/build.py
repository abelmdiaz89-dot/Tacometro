# Junta la interfaz y el motor de cálculo en un solo archivo para la app
import os
d = os.path.dirname(os.path.abspath(__file__))
app = open(os.path.join(d, 'app.html'), encoding='utf-8').read()
eng = open(os.path.join(d, 'engine.js'), encoding='utf-8').read()
assert '/*ENGINE*/' in app
out = app.replace('/*ENGINE*/', eng.replace('</script', '<\\/script'))
dst = os.path.join(d, '..', 'app', 'src', 'main', 'assets', 'index.html')
open(dst, 'w', encoding='utf-8').write(out)
print(len(out), 'bytes ->', os.path.normpath(dst))
