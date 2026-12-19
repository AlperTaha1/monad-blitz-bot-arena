// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract BotArena {
    address public owner;

    enum Prediction { NONE, UP, DOWN }

    struct Bot {
        string name;
        string strategy;
        address wallet;
        int256 score;
        uint256 wins;
        uint256 totalRounds;
        uint256 fanVotes;
        bool exists;
    }

    struct Round {
        uint256 id;
        uint256 startPrice; // Fiyat * 10000 (örneğin $1.2345 -> 12345)
        uint256 endPrice;
        bool resolved;
        uint256 timestamp;
    }

    uint256 public currentRoundId;
    address[] public botList;
    mapping(address => Bot) public bots;
    mapping(uint256 => Round) public rounds;
    // roundId => botWallet => Prediction
    mapping(uint256 => mapping(address => Prediction)) public roundPredictions;

    event BotRegistered(address indexed wallet, string name, string strategy);
    event RoundStarted(uint256 indexed roundId, uint256 startPrice, uint256 timestamp);
    event PredictionSubmitted(uint256 indexed roundId, address indexed bot, Prediction prediction, uint256 timestamp);
    event RoundResolved(uint256 indexed roundId, uint256 endPrice, uint256 timestamp);
    event FanVoted(address indexed voter, address indexed bot, uint256 newVotes);

    modifier onlyOwner() {
        require(msg.sender == owner, "Sadece owner");
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    function registerBot(address _wallet, string memory _name, string memory _strategy) external onlyOwner {
        require(!bots[_wallet].exists, "Bot zaten kayitli");
        bots[_wallet] = Bot({
            name: _name,
            strategy: _strategy,
            wallet: _wallet,
            score: 100, // Başlangıç puanı
            wins: 0,
            totalRounds: 0,
            fanVotes: 0,
            exists: true
        });
        botList.push(_wallet);
        emit BotRegistered(_wallet, _name, _strategy);
    }

    function startRound(uint256 _startPrice) external onlyOwner {
        currentRoundId++;
        rounds[currentRoundId] = Round({
            id: currentRoundId,
            startPrice: _startPrice,
            endPrice: 0,
            resolved: false,
            timestamp: block.timestamp
        });
        emit RoundStarted(currentRoundId, _startPrice, block.timestamp);
    }

    function submitPrediction(uint256 _roundId, Prediction _prediction) external {
        require(bots[msg.sender].exists, "Kayitli bot degilsin");
        require(!rounds[_roundId].resolved, "Tur zaten bitti");
        require(_prediction == Prediction.UP || _prediction == Prediction.DOWN, "Gecersiz tahmin");
        require(roundPredictions[_roundId][msg.sender] == Prediction.NONE, "Zaten tahmin yapildi");

        roundPredictions[_roundId][msg.sender] = _prediction;
        emit PredictionSubmitted(_roundId, msg.sender, _prediction, block.timestamp);
    }

    function resolveRound(uint256 _roundId, uint256 _endPrice) external onlyOwner {
        Round storage r = rounds[_roundId];
        require(!r.resolved, "Zaten sonuclandi");
        r.endPrice = _endPrice;
        r.resolved = true;

        bool wentUp = _endPrice >= r.startPrice;

        for (uint256 i = 0; i < botList.length; i++) {
            address bAddr = botList[i];
            Prediction pred = roundPredictions[_roundId][bAddr];
            if (pred != Prediction.NONE) {
                bots[bAddr].totalRounds++;
                if ((wentUp && pred == Prediction.UP) || (!wentUp && pred == Prediction.DOWN)) {
                    bots[bAddr].score += 10;
                    bots[bAddr].wins++;
                } else {
                    bots[bAddr].score -= 5;
                }
            }
        }
        emit RoundResolved(_roundId, _endPrice, block.timestamp);
    }

    // İzleyiciler / Topluluk oylaması için (herhangi bir cüzdan çağırabilir)
    function voteForBot(address _botWallet) external {
        require(bots[_botWallet].exists, "Bot bulunamadi");
        bots[_botWallet].fanVotes++;
        emit FanVoted(msg.sender, _botWallet, bots[_botWallet].fanVotes);
    }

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
}