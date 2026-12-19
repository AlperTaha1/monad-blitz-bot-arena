// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Pyth Core (pull oracle) arayüzünün ihtiyacımız olan kısmı.
interface IPyth {
    struct Price {
        int64 price;
        uint64 conf;
        int32 expo;
        uint256 publishTime;
    }
    struct PriceFeed {
        bytes32 id;
        Price price;
        Price emaPrice;
    }

    function getUpdateFee(bytes[] calldata updateData) external view returns (uint256 feeAmount);

    function parsePriceFeedUpdates(
        bytes[] calldata updateData,
        bytes32[] calldata priceIds,
        uint64 minPublishTime,
        uint64 maxPublishTime
    ) external payable returns (PriceFeed[] memory priceFeeds);
}

/// BotArena v2
///
/// Kural: ZİNCİR karar verir, biz değil.
///  - Owner / admin yok. Turu kim isterse açar, kilitler, sonuçlandırır (permissionless keeper).
///  - Fiyatı biz vermeyiz. Referans ve bitiş fiyatı Pyth imzalı güncellemeden kontratın içinde
///    doğrulanır ve yayın zamanı (publishTime) kontrat tarafından zorlanan pencerede olmak zorundadır.
///  - Tahminler commit-reveal: commit penceresinde sadece hash girilir, referans fiyat ancak
///    reveal penceresi KAPANDIKTAN sonra yayınlanmış bir fiyat olabilir. Fiyatı görüp tahmin etmek
///    veya birbirinin tahminini kopyalamak mümkün değil.
///  - Her tahmin stake ister (MON). Kazananlar havuzu paylaşır, kaybeden ve reveal etmeyen stake'ini
///    kaybeder. Takılı kalan tur zaman aşımından sonra herkese iade edilir (voidRound).
contract BotArena {
    enum Prediction { NONE, UP, DOWN }
    enum Outcome { NONE, UP, DOWN, FLAT }

    struct Bot {
        string name;
        string strategy;
        address wallet;
        int256 pnl; // wei cinsinden net kar/zarar (sıfır toplamlı)
        uint256 wins;
        uint256 totalRounds; // sadece kazanan/kaybeden olarak sonuçlanan turlar
        uint256 fanVotes;
        bool exists;
    }

    struct Round {
        uint64 commitEnd;
        uint64 revealEnd;
        uint64 lockPublish; // referans fiyatın Pyth yayın zamanı
        uint64 endPublish; // bitiş fiyatının Pyth yayın zamanı
        int64 lockPrice;
        int64 endPrice;
        int32 expo; // gerçek fiyat = price * 10^expo
        bool locked;
        bool resolved;
        bool voided;
        Outcome outcome;
    }

    uint256 public constant MAX_PARTICIPANTS = 32;

    IPyth public immutable pyth;
    bytes32 public immutable priceId;
    uint256 public immutable stake;
    uint64 public immutable commitWindow;
    uint64 public immutable revealWindow;
    uint64 public immutable horizon; // referans fiyattan bitiş fiyatına kadar geçen süre (sn)
    uint64 public immutable maxDelay; // Pyth fiyatının kabul edilen pencere genişliği (sn)
    uint64 public immutable voidAfter; // takılı turun iade edilme süresi (sn)

    uint256 public currentRoundId;
    address[] public botList;
    mapping(address => Bot) public bots;
    mapping(uint256 => Round) public rounds;
    mapping(uint256 => address[]) internal participants;
    mapping(uint256 => mapping(address => bytes32)) public commitments;
    mapping(uint256 => mapping(address => Prediction)) public revealed;
    mapping(address => address) public votedFor;
    mapping(address => uint256) public claimable;

    event BotRegistered(address indexed wallet, string name, string strategy);
    event RoundStarted(uint256 indexed roundId, uint64 commitEnd, uint64 revealEnd, uint256 timestamp);
    event PredictionCommitted(uint256 indexed roundId, address indexed bot, bytes32 commitment, uint256 timestamp);
    event PredictionRevealed(uint256 indexed roundId, address indexed bot, uint8 prediction, uint256 timestamp);
    event RoundLocked(uint256 indexed roundId, int64 lockPrice, int32 expo, uint64 publishTime);
    event RoundResolved(
        uint256 indexed roundId,
        Outcome outcome,
        int64 lockPrice,
        int64 endPrice,
        int32 expo,
        uint256 winners
    );
    event RoundVoided(uint256 indexed roundId);
    event FanVoted(address indexed voter, address indexed bot, uint256 newVotes);

    constructor(
        address _pyth,
        bytes32 _priceId,
        uint256 _stake,
        uint64 _commitWindow,
        uint64 _revealWindow,
        uint64 _horizon,
        uint64 _maxDelay,
        uint64 _voidAfter
    ) {
        require(_pyth != address(0) && _stake > 0 && _maxDelay > 0, "Gecersiz ayar");
        pyth = IPyth(_pyth);
        priceId = _priceId;
        stake = _stake;
        commitWindow = _commitWindow;
        revealWindow = _revealWindow;
        horizon = _horizon;
        maxDelay = _maxDelay;
        voidAfter = _voidAfter;
    }

    // ───────────────────────── Bot kaydı (herkes kendi cüzdanıyla) ─────────────────────────

    function registerBot(string calldata _name, string calldata _strategy) external {
        require(!bots[msg.sender].exists, "Bot zaten kayitli");
        require(bytes(_name).length > 0 && bytes(_name).length <= 32, "Isim 1-32 karakter");
        require(bytes(_strategy).length <= 64, "Strateji en fazla 64 karakter");
        bots[msg.sender] = Bot(_name, _strategy, msg.sender, 0, 0, 0, 0, true);
        botList.push(msg.sender);
        emit BotRegistered(msg.sender, _name, _strategy);
    }

    // ───────────────────────── Tur akışı ─────────────────────────

    /// Herkes çağırabilir. Önceki tur bitmeden yeni tur açılamaz.
    function startRound() external returns (uint256 id) {
        require(currentRoundId == 0 || rounds[currentRoundId].resolved, "Onceki tur bitmedi");
        id = ++currentRoundId;
        Round storage r = rounds[id];
        r.commitEnd = uint64(block.timestamp) + commitWindow;
        r.revealEnd = r.commitEnd + revealWindow;
        emit RoundStarted(id, r.commitEnd, r.revealEnd, block.timestamp);
    }

    function commitmentOf(uint256 roundId, address bot, Prediction prediction, bytes32 salt)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encodePacked(roundId, bot, uint8(prediction), salt));
    }

    /// Commit: tahminin hash'i + stake. Referans fiyat henüz var olmayan bir andır.
    function commit(uint256 roundId, bytes32 commitment) external payable {
        Round storage r = rounds[roundId];
        require(bots[msg.sender].exists, "Kayitli bot degilsin");
        require(r.commitEnd != 0, "Tur yok");
        require(block.timestamp < r.commitEnd, "Commit suresi doldu");
        require(msg.value == stake, "Stake yanlis");
        require(commitment != bytes32(0), "Bos commit");
        require(commitments[roundId][msg.sender] == bytes32(0), "Zaten commit edildi");
        require(participants[roundId].length < MAX_PARTICIPANTS, "Tur dolu");

        commitments[roundId][msg.sender] = commitment;
        participants[roundId].push(msg.sender);
        emit PredictionCommitted(roundId, msg.sender, commitment, block.timestamp);
    }

    /// Reveal: commit penceresi kapandıktan sonra, reveal bitmeden. Hash tutmazsa reddedilir.
    function reveal(uint256 roundId, Prediction prediction, bytes32 salt) external {
        require(prediction == Prediction.UP || prediction == Prediction.DOWN, "Gecersiz tahmin");
        Round storage r = rounds[roundId];
        require(block.timestamp >= r.commitEnd && block.timestamp < r.revealEnd, "Reveal penceresi disi");
        bytes32 c = commitments[roundId][msg.sender];
        require(c != bytes32(0), "Commit yok");
        require(revealed[roundId][msg.sender] == Prediction.NONE, "Zaten reveal edildi");
        require(commitmentOf(roundId, msg.sender, prediction, salt) == c, "Hash uyusmuyor");

        revealed[roundId][msg.sender] = prediction;
        emit PredictionRevealed(roundId, msg.sender, uint8(prediction), block.timestamp);
    }

    /// Referans fiyatı kilitler. Fiyat, reveal bittikten SONRA yayınlanmış Pyth fiyatı olmak zorunda.
    function lockRound(uint256 roundId, bytes[] calldata updateData) external payable {
        Round storage r = rounds[roundId];
        require(r.revealEnd != 0 && !r.locked && !r.resolved, "Tur kilitlenemez");
        require(block.timestamp >= r.revealEnd, "Reveal suresi bitmedi");

        (int64 p, int32 e, uint64 t, uint256 fee) = _parsePrice(updateData, r.revealEnd, r.revealEnd + maxDelay);
        r.lockPrice = p;
        r.expo = e;
        r.lockPublish = t;
        r.locked = true;
        emit RoundLocked(roundId, p, e, t);
        _refundExtra(fee);
    }

    /// Bitiş fiyatıyla turu sonuçlandırır ve ödemeleri dağıtır.
    /// Fiyat, referans fiyattan en az `horizon` saniye sonra yayınlanmış olmak zorunda.
    function settleRound(uint256 roundId, bytes[] calldata updateData) external payable {
        Round storage r = rounds[roundId];
        require(r.locked && !r.resolved, "Tur sonuclanamaz");
        uint64 minT = r.lockPublish + horizon;
        require(block.timestamp >= minT, "Ufuk dolmadi");

        (int64 p, int32 e, uint64 t, uint256 fee) = _parsePrice(updateData, minT, minT + maxDelay);
        require(e == r.expo, "Expo degisti");

        r.endPrice = p;
        r.endPublish = t;
        r.resolved = true;
        Outcome o = p > r.lockPrice ? Outcome.UP : (p < r.lockPrice ? Outcome.DOWN : Outcome.FLAT);
        r.outcome = o;

        uint256 winners = _distribute(roundId, o);
        emit RoundResolved(roundId, o, r.lockPrice, p, e, winners);
        _refundExtra(fee);
    }

    /// Takılı kalan tur (keeper yok, oracle yok) zaman aşımından sonra herkese iade edilir.
    function voidRound(uint256 roundId) external {
        Round storage r = rounds[roundId];
        require(r.revealEnd != 0 && !r.resolved, "Tur yok veya bitmis");
        uint256 deadline = r.locked
            ? uint256(r.lockPublish) + horizon + voidAfter
            : uint256(r.revealEnd) + voidAfter;
        require(block.timestamp > deadline, "Zaman asimi yok");

        r.resolved = true;
        r.voided = true;
        address[] storage ps = participants[roundId];
        for (uint256 i = 0; i < ps.length; i++) {
            _pay(ps[i], stake);
        }
        emit RoundVoided(roundId);
    }

    /// Gaz limiti yüzünden gönderilemeyen ödemeleri çeker.
    function withdraw() external {
        uint256 amt = claimable[msg.sender];
        require(amt > 0, "Bakiye yok");
        claimable[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amt}("");
        require(ok, "Transfer basarisiz");
    }

    // ───────────────────────── Topluluk oyu (cüzdan başına 1 oy) ─────────────────────────

    function voteForBot(address _botWallet) external {
        require(bots[_botWallet].exists, "Bot bulunamadi");
        address prev = votedFor[msg.sender];
        require(prev != _botWallet, "Zaten bu botu destekliyorsun");
        if (prev != address(0)) bots[prev].fanVotes--;
        votedFor[msg.sender] = _botWallet;
        bots[_botWallet].fanVotes++;
        emit FanVoted(msg.sender, _botWallet, bots[_botWallet].fanVotes);
    }

    // ───────────────────────── Okuma ─────────────────────────

    function getAllBots() external view returns (Bot[] memory) {
        Bot[] memory result = new Bot[](botList.length);
        for (uint256 i = 0; i < botList.length; i++) {
            result[i] = bots[botList[i]];
        }
        return result;
    }

    function getBotCount() external view returns (uint256) {
        return botList.length;
    }

    function getRound(uint256 roundId) external view returns (Round memory) {
        return rounds[roundId];
    }

    function getParticipants(uint256 roundId) external view returns (address[] memory) {
        return participants[roundId];
    }

    // ───────────────────────── İç mantık ─────────────────────────

    function _parsePrice(bytes[] calldata updateData, uint64 minT, uint64 maxT)
        internal
        returns (int64 price, int32 expo, uint64 publishTime, uint256 fee)
    {
        fee = pyth.getUpdateFee(updateData);
        require(msg.value >= fee, "Pyth ucreti yetersiz");

        bytes32[] memory ids = new bytes32[](1);
        ids[0] = priceId;
        IPyth.PriceFeed[] memory feeds = pyth.parsePriceFeedUpdates{value: fee}(updateData, ids, minT, maxT);

        require(feeds.length == 1 && feeds[0].id == priceId, "Yanlis feed");
        IPyth.Price memory p = feeds[0].price;
        require(p.price > 0, "Gecersiz fiyat");
        require(p.publishTime >= minT && p.publishTime <= maxT, "Fiyat zamani pencere disi");
        return (p.price, p.expo, uint64(p.publishTime), fee);
    }

    function _refundExtra(uint256 fee) internal {
        uint256 extra = msg.value - fee;
        if (extra > 0) {
            (bool ok,) = msg.sender.call{value: extra}("");
            require(ok, "Iade basarisiz");
        }
    }

    function _tally(uint256 roundId, Outcome o) internal view returns (uint256 winners, uint256 revealers) {
        address[] storage ps = participants[roundId];
        for (uint256 i = 0; i < ps.length; i++) {
            Prediction p = revealed[roundId][ps[i]];
            if (p != Prediction.NONE) {
                revealers++;
                if (uint8(p) == uint8(o)) winners++; // FLAT hiçbir tahminle eşleşmez
            }
        }
    }

    /// Havuz dağıtımı:
    ///  1) Doğru bilen varsa: havuz doğru bilenlere eşit bölünür (kaybeden + reveal etmeyen stake'ini kaybeder).
    ///  2) Doğru bilen yoksa ama reveal eden varsa (FLAT veya herkes yanlış): havuz reveal edenlere bölünür.
    ///  3) Kimse reveal etmediyse: herkese iade.
    function _distribute(uint256 roundId, Outcome o) internal returns (uint256 winners) {
        address[] storage ps = participants[roundId];
        uint256 n = ps.length;
        if (n == 0) return 0;

        uint256 revealers;
        (winners, revealers) = _tally(roundId, o);
        uint8 mode = winners > 0 ? 1 : (revealers > 0 ? 2 : 3);
        uint256 claimants = mode == 1 ? winners : (mode == 2 ? revealers : n);
        _payAll(roundId, o, mode, claimants, n * stake);
    }

    function _payAll(uint256 roundId, Outcome o, uint8 mode, uint256 claimants, uint256 pool) internal {
        address[] storage ps = participants[roundId];
        uint256 share = pool / claimants;
        uint256 given;
        uint256 k;
        for (uint256 i = 0; i < ps.length; i++) {
            address b = ps[i];
            Prediction p = revealed[roundId][b];
            bool isClaimant = mode == 1 ? (uint8(p) == uint8(o)) : (mode == 2 ? p != Prediction.NONE : true);

            uint256 amount;
            if (isClaimant) {
                k++;
                amount = (k == claimants) ? pool - given : share; // son kazanan kuruş artığını alır
                given += amount;
            }
            if (mode == 1 && p != Prediction.NONE) {
                bots[b].totalRounds++;
                if (isClaimant) bots[b].wins++;
            }
            bots[b].pnl += int256(amount) - int256(stake);
            _pay(b, amount);
        }
    }

    function _pay(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount, gas: 50_000}("");
        if (!ok) claimable[to] += amount;
    }
}