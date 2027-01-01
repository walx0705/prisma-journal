// 伪装首页：一个看起来普通的东京社区咖啡烘焙店页面。
// 根路径与所有未匹配路径都返回它，不带任何代理特征。
export const HOME_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Hikari Coffee Roasters — Kiyosumi, Tokyo</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family: Georgia, 'Times New Roman', serif; color:#2e2a26; background:#faf7f2; line-height:1.65; }
  header { background:#3b2f2a; color:#f3ead9; padding:18px 0; }
  .wrap { width:92%; max-width:980px; margin:0 auto; }
  .nav { display:flex; justify-content:space-between; align-items:center; }
  .brand { font-size:22px; letter-spacing:2px; }
  .brand small { display:block; font-size:11px; letter-spacing:3px; color:#c9a86a; }
  nav a { color:#f3ead9; text-decoration:none; margin-left:22px; font-size:14px; }
  nav a:hover { color:#c9a86a; }
  .hero { background:linear-gradient(135deg,#5a4234 0%,#8a6a4f 55%,#c9a86a 100%); color:#fff; padding:90px 0 80px; text-align:center; }
  .hero h1 { font-size:40px; font-weight:normal; margin-bottom:14px; }
  .hero p { font-size:17px; opacity:.92; max-width:620px; margin:0 auto; }
  section { padding:56px 0 8px; }
  h2 { font-size:26px; font-weight:normal; color:#3b2f2a; margin-bottom:16px; border-bottom:2px solid #c9a86a; display:inline-block; padding-bottom:6px; }
  .cols { display:grid; grid-template-columns:1fr 1fr; gap:34px; }
  .card { background:#fff; border:1px solid #e6ded2; border-radius:8px; padding:22px; }
  .card h3 { font-size:18px; margin-bottom:8px; color:#5a4234; }
  .menu-item { display:flex; justify-content:space-between; padding:7px 0; border-bottom:1px dashed #ddd2c2; font-size:15px; }
  .menu-item:last-child { border-bottom:none; }
  table.hours { width:100%; border-collapse:collapse; font-size:15px; }
  table.hours td { padding:6px 0; border-bottom:1px dashed #ddd2c2; }
  footer { margin-top:56px; background:#3b2f2a; color:#cbbfa9; padding:28px 0; font-size:13px; text-align:center; }
  @media (max-width:720px){ .cols{grid-template-columns:1fr;} .hero h1{font-size:30px;} nav a{margin-left:12px;} }
</style>
</head>
<body>
<header>
  <div class="wrap nav">
    <div class="brand">HIKARI<small>COFFEE ROASTERS</small></div>
    <nav>
      <a href="#about">About</a><a href="#menu">Menu</a><a href="#visit">Visit</a>
    </nav>
  </div>
</header>
<div class="hero">
  <div class="wrap">
    <h1>Small-batch coffee, roasted weekly in Kiyosumi</h1>
    <p>We are a tiny roastery and standing coffee bar a short walk from Kiyosumi-shirakawa Station. Beans are roasted every Tuesday and Friday, and sold until they run out.</p>
  </div>
</div>
<section id="about">
  <div class="wrap">
    <h2>About us</h2>
    <p>Hikari Coffee Roasters opened in 2019 in a converted machiya storehouse. We buy from a small number of farms in Ethiopia, Colombia and Sumatra, roast in 12&nbsp;kg batches, and keep the menu short so everything stays fresh. There are no seats inside — just a counter, a bench out front, and the smell of the roast drifting down the street.</p>
  </div>
</section>
<section id="menu">
  <div class="wrap cols">
    <div class="card">
      <h3>Drinks</h3>
      <div class="menu-item"><span>Espresso</span><span>¥450</span></div>
      <div class="menu-item"><span>Cortado</span><span>¥520</span></div>
      <div class="menu-item"><span>Hand drip (single origin)</span><span>¥600</span></div>
      <div class="menu-item"><span>Café latte</span><span>¥580</span></div>
      <div class="menu-item"><span>Cold brew (seasonal)</span><span>¥620</span></div>
    </div>
    <div class="card">
      <h3>Beans to take home</h3>
      <div class="menu-item"><span>Ethiopia Guji — 200g</span><span>¥1,600</span></div>
      <div class="menu-item"><span>Colombia Huila — 200g</span><span>¥1,500</span></div>
      <div class="menu-item"><span>Sumatra Mandheling — 200g</span><span>¥1,550</span></div>
      <div class="menu-item"><span>Hikari house blend — 200g</span><span>¥1,400</span></div>
      <div class="menu-item"><span>Decaf Colombia — 200g</span><span>¥1,500</span></div>
    </div>
  </div>
</section>
<section id="visit">
  <div class="wrap cols">
    <div>
      <h2>Visit</h2>
      <p>2-14-8 Kiyosumi, Koto City, Tokyo<br>
      4 minutes from Kiyosumi-shirakawa Station (Hanzomon / Oedo lines), exit A3.<br>
      Tel: 03-0000-0000</p>
    </div>
    <div>
      <h2>Hours</h2>
      <table class="hours">
        <tr><td>Tuesday – Friday</td><td>8:00 – 17:00</td></tr>
        <tr><td>Saturday</td><td>9:00 – 17:00</td></tr>
        <tr><td>Sunday</td><td>9:00 – 15:00</td></tr>
        <tr><td>Monday</td><td>Closed (roasting day)</td></tr>
      </table>
      <p id="open-now" style="margin-top:10px;font-size:14px;color:#5a4234;"></p>
    </div>
  </div>
</section>
<footer>
  <div class="wrap">© 2026 Hikari Coffee Roasters. All rights reserved.</div>
</footer>
<script>
  (function () {
    var el = document.getElementById('open-now');
    if (!el) return;
    var now = new Date();
    var day = now.getDay(); // 0 Sun .. 6 Sat
    var h = now.getHours() + now.getMinutes() / 60;
    var open = null;
    if (day === 1) open = null;
    else if (day === 0) open = [9, 15];
    else if (day === 6) open = [9, 17];
    else open = [8, 17];
    el.textContent = open && h >= open[0] && h < open[1] ? 'We are open now — come by for a cup.' : 'We are closed at the moment. See you during opening hours.';
  })();
</script>
</body>
</html>
`;
