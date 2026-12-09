// Synthesize a fresh identity per signup session. Meta clusters new accounts
// by display name, birthday and password hash; reusing settings values across
// a batch of signups is the single strongest cluster signal (observed as
// /accounts/suspended/ "Confirm you're human" immediately after OTP submit).
// The pools below widen GIVENS/FAMILY beyond the puppeteer signer defaults and
// bias names toward the signup country so locale + name together look native.
const crypto = require('crypto');

const GIVENS = {
  default: ['chloe','maya','ivy','noa','ellie','sana','mika','lia','juno','ren','kai','leo','theo','mila','nora','ava','emi','yuki','aya','rina','harper','isla','freya','rowan','tessa','sloane','elise','alina','poppy','daisy','iris','wren','juno','clara','stella','amara','sage','luna','ember','willa'],
  SG: ['wei','jia','min','li','ying','ling','xin','hui','mei','xuan','aisha','amira','priya','nisha','daniel','marcus','ethan','joel','isaac','matthew','siti','noor','rania','kavi','arjun','rohan','zi','jun','hao','yong'],
  JP: ['yuki','aya','rina','hana','mika','emi','nao','yui','mei','rei','yuto','hiro','ren','sota','kaito','daiki','taro','shou','akira','ryo','haru','sora','aoi','ayumi','kenta','takumi','naoki','tsubasa'],
  KR: ['minji','seojin','yuna','jihoo','suah','hyejin','jiwon','dayun','sian','eunji','minjun','joon','sungho','junho','jiwoo','hyunwoo','dohyun','taeyang'],
  TW: ['xinyi','yuting','chenwei','zihan','jiahao','yijun','kaiwen','peiling','yuxuan','mingjie','tzuyu','chunghan','meilin','jiaxuan'],
  US: ['chloe','maya','ivy','ellie','mila','ava','emma','olivia','sophia','isla','liam','noah','ethan','mason','logan','jack','owen','leo','theo','riley','zoe','grace','lily','nora','hannah','ella','scarlett','aria','jasper','micah'],
  GB: ['harper','isla','freya','rowan','tessa','poppy','sloane','elise','daisy','amelia','harry','oliver','jack','oscar','noah','charlie','george','freddie','archie','henry','phoebe','matilda','clemmie','edith'],
  CA: ['chloe','emma','ava','mila','ella','noah','liam','ethan','owen','lucas','charlotte','amelia','harper','abigail'],
  AU: ['charlie','mia','olivia','harper','amelia','ava','ruby','isla','oliver','jack','noah','leo','lachlan','hudson'],
  DE: ['lena','lara','mia','emma','hanna','anna','julia','sophia','leon','paul','elias','noah','luca','ben','finn','jonas','felix'],
  FR: ['chloé','camille','manon','louise','jade','lina','emma','clement','hugo','louis','gabriel','arthur','jules','raphael'],
  BR: ['sofia','helena','alice','laura','manuela','valentina','isabela','gabriel','miguel','arthur','heitor','davi','lorenzo','theo'],
  ES: ['lucia','sofia','martina','valeria','paula','daniela','hugo','martin','mateo','leo','alejandro','pablo','dani','adrian'],
  MX: ['sofia','ximena','camila','regina','mariana','valentina','santiago','mateo','diego','alejandro','emiliano','daniel','sebastian','maximiliano'],
  IT: ['giulia','sofia','aurora','alice','ginevra','emma','leonardo','lorenzo','francesco','alessandro','mattia','andrea','gabriele','riccardo'],
  TR: ['defne','zeynep','elif','azra','ela','asya','mira','eymen','kerem','yusuf','emir','umut','ali','mert'],
  IN: ['aarav','vivaan','aditya','ishaan','arjun','reyansh','ayaan','krishna','advait','ananya','diya','saanvi','pari','aadhya','isha','mira'],
  TH: ['nattha','preeya','kanya','siri','sunee','ploy','mint','nam','jai','praew','nattawut','somchai','anan','kittipong','krit','veerawat'],
  VN: ['linh','mai','trang','thu','hoa','anh','minh','tuan','khoa','nam','phuc','dung','long','quan'],
  PH: ['angelica','maria','jasmine','sofia','ella','isabella','andrea','mikhail','joshua','daniel','jericho','marco','paolo','miguel'],
  ID: ['siti','aisyah','putri','ayu','dewi','maya','citra','budi','bayu','dimas','rama','yoga','adi','aditya','arya','rizky'],
  MY: ['aisyah','nuraini','siti','nurul','amira','daniel','ahmad','hakim','adam','harith','afif','syafiq'],
  AR: ['sofia','mia','valentina','alma','emma','lucia','mateo','benjamin','felipe','santiago','joaquin','bastian'],
  CL: ['emilia','agustina','isidora','sofia','trinidad','antonia','agustin','matias','tomas','vicente','joaquin','cristobal'],
  CO: ['maria','sofia','isabella','mariana','valentina','santiago','samuel','santiago','mateo','alejandro'],
  NL: ['sophie','emma','julia','tess','olivia','mila','daan','sem','noah','liam','luca','finn','lars'],
  BE: ['louise','emma','jade','alice','olivia','noah','liam','louis','adam','jules'],
  PL: ['zuzanna','julia','maja','hanna','zofia','lena','jakub','antoni','jan','filip','aleksander','franciszek'],
  SE: ['alice','maja','elsa','agnes','wilma','ebba','william','liam','noah','hugo','elias','oliver','axel','lucas'],
  NO: ['nora','emma','olivia','ella','sofie','ingrid','jakob','emil','oliver','noah','william','oskar'],
  FI: ['aino','emilia','sofia','aada','helmi','venla','elias','onni','leevi','oliver','noel','eetu'],
  DK: ['alma','ella','freja','clara','ida','agnes','oscar','noah','william','karl','lucas','oliver'],
  CH: ['lia','mia','emma','sofia','lara','elin','liam','noah','matteo','elias','gabriel','leon'],
  AT: ['emma','hannah','sophia','marie','mia','laura','maximilian','lukas','david','felix','jonas','tobias'],
  IE: ['grace','emily','mia','sophie','ella','lucy','noah','conor','liam','sean','oscar','callum'],
  NZ: ['harper','isla','charlotte','mia','olivia','oliver','jack','noah','mason','hunter'],
  ZA: ['amara','olwethu','thandi','asanda','lerato','jaden','aiden','lucas','tyler','ethan'],
  AE: ['mariam','fatima','layla','noor','sara','omar','zayed','khalid','ahmed','rashid'],
};

const FAMILIES = {
  default: ['walker','hart','vega','kim','sato','ito','hale','yuen','park','cruz','west','lane','holt','may','quinn','chen','sol','wren','lee','tanaka','wong','ng','khan','singh','reyes','rivera','morales','jones','taylor','brown','davis','wilson','clark','young','king','wright'],
  SG: ['tan','lim','lee','ng','ong','goh','teo','chua','ho','koh','chen','wong','khan','singh','kaur','abdullah','rahman','ismail','pillai','kumar','balan','chandran','lau','tay','sim','seah','gan','toh','pang'],
  JP: ['sato','ito','tanaka','watanabe','suzuki','takahashi','yamamoto','nakamura','kobayashi','kato','yoshida','mori','hayashi','shimizu','inoue','kimura','matsumoto','saito','nakajima','ikeda'],
  KR: ['kim','lee','park','choi','jeong','jang','jung','kang','cho','yoon','shin','lim','han','oh','seo','kwon','hwang','ahn','song','ryu'],
  TW: ['chen','lin','huang','chang','li','wang','wu','liu','tsai','yang','hsu','cheng','hsieh','kuo','lu','pan'],
  US: ['walker','hart','hale','lane','holt','quinn','sol','wren','lee','reyes','rivera','morales','jones','taylor','brown','davis','miller','wilson','anderson','thomas','jackson','white','harris','clark'],
  GB: ['hart','walker','hale','lane','holt','quinn','wren','jones','taylor','brown','davies','evans','thomas','roberts','johnson','robinson','wright','thompson','walker','white','green','hall'],
  CA: ['walker','hart','taylor','brown','smith','campbell','martin','roy','gagnon','tremblay','bouchard','lavoie'],
  AU: ['walker','hart','taylor','brown','campbell','ryan','murphy','kelly','obrien'],
  DE: ['schmidt','müller','meier','fischer','weber','wagner','becker','schulz','hoffmann','koch','bauer','richter'],
  FR: ['martin','bernard','thomas','petit','robert','richard','durand','dubois','moreau','laurent','simon','michel'],
  BR: ['silva','santos','oliveira','souza','rodrigues','ferreira','alves','pereira','lima','gomes','costa','ribeiro'],
  ES: ['garcia','martinez','rodriguez','fernandez','lopez','gonzalez','sanchez','ramirez','perez','gomez','navarro'],
  MX: ['garcia','martinez','hernandez','lopez','gonzalez','rodriguez','perez','sanchez','ramirez','cruz','flores','gomez'],
  IT: ['rossi','bianchi','romano','colombo','ricci','marino','greco','bruno','esposito','gallo','conti','ferrari'],
  TR: ['yilmaz','kaya','demir','sahin','celik','yildiz','yildirim','ozturk','aydin','arslan','dogan','kilic'],
  IN: ['sharma','verma','kumar','singh','gupta','patel','mehta','jain','agarwal','nair','reddy','rao','iyer','menon','desai'],
  TH: ['chaiyaphum','srisuwan','phanthong','rattanakorn','pongpanit','thongchai','supachai','wattana'],
  VN: ['nguyen','tran','le','pham','hoang','phan','vu','dang','bui','do','ho','ngo','duong','ly'],
  PH: ['santos','reyes','cruz','bautista','gonzales','garcia','mendoza','castro','villanueva','ramos','ramirez','delacruz'],
  ID: ['wijaya','susanto','santoso','hartono','kurniawan','setiawan','halim','gunawan','pratama','putra','siregar','nasution'],
  MY: ['abdullah','ismail','hassan','rahman','karim','razak','rashid','osman','ibrahim','ahmad','tan','lim','chong'],
  AR: ['garcia','rodriguez','gonzalez','fernandez','lopez','martinez','perez','gomez','sanchez','romero','sosa','diaz'],
  CL: ['gonzalez','munoz','rodriguez','soto','diaz','perez','contreras','silva','martinez','sepulveda','morales'],
  CO: ['garcia','rodriguez','gonzalez','martinez','perez','sanchez','gomez','ramirez','torres','diaz','vargas'],
  NL: ['de vries','jansen','van den berg','bakker','de jong','van dijk','visser','smit','meijer','mulder','de boer'],
  BE: ['peeters','janssens','maes','jacobs','mertens','willems','claes','goossens','wouters','de smet'],
  PL: ['nowak','kowalski','wisniewski','wojcik','kowalczyk','kaminski','lewandowski','zielinski','szymanski','dabrowski'],
  SE: ['andersson','johansson','karlsson','nilsson','eriksson','larsson','olsson','persson','svensson','gustafsson'],
  NO: ['hansen','johansen','olsen','larsen','andersen','nilsen','pedersen','kristiansen','jensen','karlsen'],
  FI: ['korhonen','virtanen','makinen','nieminen','makela','hamalainen','laine','heikkinen','koskinen','jarvinen'],
  DK: ['jensen','nielsen','hansen','pedersen','andersen','christensen','larsen','sorensen','rasmussen','jorgensen'],
  CH: ['müller','meier','schmid','keller','weber','huber','schneider','brunner','fischer','baumann'],
  AT: ['gruber','huber','bauer','wagner','müller','pichler','steiner','moser','mayer','hofer'],
  IE: ['murphy','kelly','ryan','sullivan','walsh','obrien','byrne','obrien','gallagher','doyle'],
  NZ: ['walker','campbell','taylor','williams','wilson','smith','brown','anderson'],
  ZA: ['nkosi','mokoena','ndlovu','dlamini','khumalo','zulu','vanderberg','botha','venter','pretorius'],
  AE: ['alfarsi','almansoori','alshamsi','almarzooqi','alnuaimi','alhashemi'],
};

function pickList(dict, country) {
  const specific = dict[country] || [];
  return specific.length >= 10 ? specific : specific.concat(dict.default);
}

function rand(n) { return crypto.randomInt(0, n); }
function choose(list) { return list[rand(list.length)]; }
function digits(n) { let s = ''; for (let i = 0; i < n; i++) s += rand(10); return s; }

function sanitizeLocalPart(value) {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function makeUsername(given, family) {
  const g = sanitizeLocalPart(given);
  const f = sanitizeLocalPart(family);
  const style = rand(6);
  const num = digits(2);
  if (style === 0) return `${g}.${f}${num}`;
  if (style === 1) return `${g}_${f}${num}`;
  if (style === 2) return `${g}${f}.${num}`;
  if (style === 3) return `${g}${digits(3)}${f.slice(0, 3)}`;
  if (style === 4) return `${g}.${f}.${num}`;
  return `${g}${f}${digits(2)}`;
}

function makeBirthDate() {
  // Signup age 20–34 is plausible across the countries we target and avoids
  // IG's tighter under-18 rails and over-45 pattern anomalies.
  const now = new Date();
  const ageYears = 20 + rand(15);
  const year = now.getUTCFullYear() - ageYears;
  const month = 1 + rand(12);
  const day = 1 + rand(28); // 1–28 keeps every month valid without leap logic
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// Character sets exclude visually ambiguous letters (I l O 0 1) because the
// value never needs to be dictated aloud and IG's strength meter is happier
// with the tighter alphabet.
const PASS_LOWER = 'abcdefghjkmnpqrstuvwxyz';
const PASS_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const PASS_DIGITS = '23456789';
const PASS_SYMBOLS = '!@#$%^&*';

function makePassword() {
  const len = 12 + rand(4); // 12–15
  const required = [choose(PASS_UPPER), choose(PASS_LOWER), choose(PASS_DIGITS), choose(PASS_SYMBOLS)];
  const all = PASS_LOWER + PASS_UPPER + PASS_DIGITS + PASS_SYMBOLS;
  while (required.length < len) required.push(choose(all));
  for (let i = required.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [required[i], required[j]] = [required[j], required[i]];
  }
  return required.join('');
}

function synthesizeIdentity({country = 'US'} = {}) {
  const given = choose(pickList(GIVENS, country));
  const family = choose(pickList(FAMILIES, country));
  const fullName = given.split(' ').map(w => w[0].toUpperCase() + w.slice(1)).join(' ') + ' ' +
                   family.split(' ').map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
  return {fullName, username: makeUsername(given, family), birthDate: makeBirthDate(), password: makePassword()};
}

module.exports = {synthesizeIdentity, makePassword, makeBirthDate, makeUsername};
